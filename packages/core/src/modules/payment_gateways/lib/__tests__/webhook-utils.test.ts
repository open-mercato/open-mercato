import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { claimWebhookProcessing, releaseWebhookClaim, stageWebhookClaim } from '../webhook-utils'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const { findOneWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find') as {
  findOneWithDecryption: jest.Mock
}

function makeUniqueConstraintError(): UniqueConstraintViolationException {
  const error = new UniqueConstraintViolationException(
    new Error('duplicate key value violates unique constraint "gateway_webhook_events_idempotency_unique"'),
  )
  ;(error as unknown as Record<string, unknown>).constraint = 'gateway_webhook_events_idempotency_unique'
  return error
}

describe('payment gateway webhook utils', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('claims a webhook only once when the unique constraint is hit', async () => {
    const record = { id: 'evt_1' }
    const flush = jest.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(makeUniqueConstraintError())
    const persist = jest.fn(() => ({ flush }))
    const em = {
      create: jest.fn().mockReturnValue(record),
      persist,
    }

    await expect(
      claimWebhookProcessing(
        em as never,
        'evt_1',
        'stripe',
        { organizationId: 'org_1', tenantId: 'tenant_1' },
        'payment_intent.succeeded',
      ),
    ).resolves.toBe(true)

    await expect(
      claimWebhookProcessing(
        em as never,
        'evt_1',
        'stripe',
        { organizationId: 'org_1', tenantId: 'tenant_1' },
        'payment_intent.succeeded',
      ),
    ).resolves.toBe(false)

    expect(persist).toHaveBeenCalledWith(record)
    expect(flush).toHaveBeenCalledTimes(2)
  })

  it('rethrows non-unique persistence errors instead of treating them as duplicates', async () => {
    const failure = new Error('connection terminated')
    const em = {
      create: jest.fn().mockReturnValue({ id: 'evt_2' }),
      persist: jest.fn(() => ({ flush: jest.fn().mockRejectedValue(failure) })),
    }

    await expect(
      claimWebhookProcessing(
        em as never,
        'evt_2',
        'tpay',
        { organizationId: 'org_1', tenantId: 'tenant_1' },
        'transaction.paid',
      ),
    ).rejects.toBe(failure)
  })

  it('releases a webhook claim when processing fails', async () => {
    const record = { id: 'evt_1' }
    findOneWithDecryption.mockResolvedValue(record)

    const flush = jest.fn().mockResolvedValue(undefined)
    const remove = jest.fn(() => ({ flush }))
    const em = { remove }

    await releaseWebhookClaim(
      em as never,
      'evt_1',
      'stripe',
      { organizationId: 'org_1', tenantId: 'tenant_1' },
    )

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.any(Function),
      {
        idempotencyKey: 'evt_1',
        providerKey: 'stripe',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
      },
      undefined,
      { organizationId: 'org_1', tenantId: 'tenant_1' },
    )
    expect(remove).toHaveBeenCalledWith(record)
    expect(flush).toHaveBeenCalled()
  })

  it('stages a webhook claim on the transaction entity manager without flushing it', async () => {
    findOneWithDecryption.mockResolvedValue(null)
    const record = { id: 'evt_3' }
    const create = jest.fn().mockReturnValue(record)
    const persist = jest.fn()
    const flush = jest.fn()
    const transactionEm = { create, persist, flush }
    const scope = { organizationId: 'org_1', tenantId: 'tenant_1' }

    await expect(stageWebhookClaim(transactionEm as never, 'evt_3', 'p24', scope, 'transaction.paid')).resolves.toBe(true)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      transactionEm,
      expect.any(Function),
      { idempotencyKey: 'evt_3', providerKey: 'p24', organizationId: 'org_1', tenantId: 'tenant_1' },
      undefined,
      scope,
    )
    expect(create).toHaveBeenCalledWith(expect.any(Function), {
      idempotencyKey: 'evt_3',
      providerKey: 'p24',
      eventType: 'transaction.paid',
      organizationId: 'org_1',
      tenantId: 'tenant_1',
    })
    expect(persist).toHaveBeenCalledWith(record)
    expect(flush).not.toHaveBeenCalled()
  })

  it('does not stage a webhook claim that is already recorded', async () => {
    findOneWithDecryption.mockResolvedValue({ id: 'evt_3' })
    const transactionEm = { create: jest.fn(), persist: jest.fn() }

    await expect(stageWebhookClaim(
      transactionEm as never,
      'evt_3',
      'p24',
      { organizationId: 'org_1', tenantId: 'tenant_1' },
      'transaction.paid',
    )).resolves.toBe(false)

    expect(transactionEm.create).not.toHaveBeenCalled()
    expect(transactionEm.persist).not.toHaveBeenCalled()
  })
})
