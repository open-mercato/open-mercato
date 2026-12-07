/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'

const mockFindOneWithDecryption = jest.fn()
const mockBuildPortalQuoteFilter = jest.fn()
const mockResolvePortalQuoteViewer = jest.fn()
const mockSendEmail = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('../statusHelpers', () => ({
  resolveStatusEntryIdByValue: jest.fn().mockResolvedValue('status-confirmed'),
}))

jest.mock('../portalQuoteVisibility', () => ({
  buildPortalQuoteFilter: (...args: unknown[]) => mockBuildPortalQuoteFilter(...args),
  resolvePortalQuoteViewer: (...args: unknown[]) => mockResolvePortalQuoteViewer(...args),
}))

import { acceptSentQuote, finishQuoteAcceptance } from '../quoteAcceptance'

const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'
const QUOTE_ID = '00000000-0000-4000-8000-000000000003'
const USER = '00000000-0000-4000-8000-000000000004'

function sentQuote(overrides: Record<string, unknown> = {}) {
  return {
    id: QUOTE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    quoteNumber: 'SQ-1',
    status: 'sent',
    validUntil: new Date(Date.now() + 86_400_000),
    ...overrides,
  }
}

function makeTrx() {
  return { persist: jest.fn(), flush: jest.fn().mockResolvedValue(undefined) } as unknown as EntityManager & {
    persist: jest.Mock
    flush: jest.Mock
  }
}

function makeDeps(execute: jest.Mock = jest.fn().mockResolvedValue({ result: { orderId: 'order-1' } })) {
  return {
    commandBus: { execute } as unknown as CommandBus,
    container: { resolve: jest.fn() } as unknown as AppContainer,
    request: new Request('http://localhost/api/sales/quotes/accept', { method: 'POST' }),
  }
}

const portalAuth: CustomerAuthContext = {
  sub: USER,
  sid: 'sid',
  type: 'customer',
  tenantId: TENANT,
  orgId: ORG,
  email: 'buyer@example.com',
  displayName: 'Buyer',
  customerEntityId: 'company',
  personEntityId: 'person',
  resolvedFeatures: [],
}

describe('acceptSentQuote', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolvePortalQuoteViewer.mockResolvedValue({ tenantId: TENANT, orgId: ORG, customerUserId: USER })
  })

  test('token locator with tenantId null does an unscoped token lookup under a write lock', async () => {
    const quote = sentQuote()
    mockFindOneWithDecryption.mockResolvedValueOnce(quote)
    const trx = makeTrx()
    const deps = makeDeps()
    const result = await acceptSentQuote(trx, { kind: 'token', tokenHash: 'hash' }, { tenantId: null }, deps)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      trx,
      expect.anything(),
      { acceptanceToken: 'hash', deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      undefined,
    )
    expect(result).toEqual({ quote, orderId: 'order-1' })
    expect(quote.status).toBe('confirmed')
    expect(deps.commandBus.execute).toHaveBeenCalledWith('sales.quotes.convert_to_order', expect.objectContaining({
      input: { quoteId: QUOTE_ID, acceptance: { via: 'public_link' } },
      ctx: expect.objectContaining({ auth: null, tenantId: TENANT, transactionalEm: trx, selectedOrganizationId: ORG }),
    }))
  })

  test('token locator with a tenant scopes the lookup', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(sentQuote())
    await acceptSentQuote(makeTrx(), { kind: 'token', tokenHash: 'hash' }, { tenantId: TENANT }, makeDeps())
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({ acceptanceToken: 'hash', tenantId: TENANT, deletedAt: null })
    expect(mockFindOneWithDecryption.mock.calls[0][4]).toEqual({ tenantId: TENANT })
  })

  test('a portal locator without a tenant is rejected', async () => {
    await expect(
      acceptSentQuote(makeTrx(), { kind: 'portal', quoteId: QUOTE_ID, auth: portalAuth }, { tenantId: null }, makeDeps()),
    ).rejects.toThrow('[internal]')
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  test('a portal locator re-evaluates visibility under the lock and records the portal user', async () => {
    const visibility = { tenantId: TENANT, organizationId: ORG, $or: [{ customerEntityId: 'person' }] }
    mockBuildPortalQuoteFilter.mockResolvedValueOnce(visibility)
    mockFindOneWithDecryption.mockResolvedValueOnce(sentQuote())
    const deps = makeDeps()
    await acceptSentQuote(
      makeTrx(),
      { kind: 'portal', quoteId: QUOTE_ID, auth: portalAuth },
      { tenantId: TENANT, organizationId: ORG },
      deps,
    )
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({
      $and: [
        { id: QUOTE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null, sentAt: { $ne: null } },
        visibility,
      ],
    })
    expect(mockFindOneWithDecryption.mock.calls[0][3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE })
    expect(deps.commandBus.execute).toHaveBeenCalledWith('sales.quotes.convert_to_order', expect.objectContaining({
      input: { quoteId: QUOTE_ID, acceptance: { via: 'portal', customerUserId: USER } },
    }))
  })

  test('a portal locator outside the visibility filter answers 404', async () => {
    mockBuildPortalQuoteFilter.mockResolvedValueOnce(null)
    await expect(
      acceptSentQuote(makeTrx(), { kind: 'portal', quoteId: QUOTE_ID, auth: portalAuth }, { tenantId: TENANT, organizationId: ORG }, makeDeps()),
    ).rejects.toMatchObject({ status: 404, body: { error: 'Quote not found.' } })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()

    mockBuildPortalQuoteFilter.mockResolvedValueOnce({ $or: [{ customerEntityId: 'person' }] })
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    await expect(
      acceptSentQuote(makeTrx(), { kind: 'portal', quoteId: QUOTE_ID, auth: portalAuth }, { tenantId: TENANT, organizationId: ORG }, makeDeps()),
    ).rejects.toMatchObject({ status: 404 })
  })

  test('an expired quote answers 400 expired and converts nothing', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(sentQuote({ validUntil: new Date(Date.now() - 1000) }))
    const deps = makeDeps()
    await expect(acceptSentQuote(makeTrx(), { kind: 'token', tokenHash: 'hash' }, { tenantId: null }, deps)).rejects.toMatchObject({
      status: 400,
      body: { error: 'This quote has expired.' },
    })
    expect(deps.commandBus.execute).not.toHaveBeenCalled()
  })

  test('a quote that is not sent answers 400 invalidStatus', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(sentQuote({ status: 'draft' }))
    await expect(
      acceptSentQuote(makeTrx(), { kind: 'token', tokenHash: 'hash' }, { tenantId: null }, makeDeps()),
    ).rejects.toMatchObject({ status: 400, body: { error: 'This quote cannot be accepted in its current status.' } })
  })

  test('a failed conversion propagates so the caller transaction rolls back the status flip', async () => {
    const quote = sentQuote()
    mockFindOneWithDecryption.mockResolvedValueOnce(quote)
    const trx = makeTrx()
    const failure = new Error('conversion failed')
    const deps = makeDeps(jest.fn().mockRejectedValue(failure))
    const rollback = jest.fn()
    const transactional = async <T>(work: (tx: EntityManager) => Promise<T>): Promise<T> => {
      try {
        return await work(trx)
      } catch (error) {
        rollback()
        throw error
      }
    }
    await expect(
      transactional((tx) => acceptSentQuote(tx, { kind: 'token', tokenHash: 'hash' }, { tenantId: null }, deps)),
    ).rejects.toBe(failure)
    expect(trx.flush).toHaveBeenCalledTimes(1)
    expect(rollback).toHaveBeenCalledTimes(1)
  })

  test('token and portal paths convert the same quote into the same order', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(sentQuote())
    const tokenResult = await acceptSentQuote(makeTrx(), { kind: 'token', tokenHash: 'hash' }, { tenantId: null }, makeDeps())
    mockBuildPortalQuoteFilter.mockResolvedValueOnce({ $or: [{ customerEntityId: 'person' }] })
    mockFindOneWithDecryption.mockResolvedValueOnce(sentQuote())
    const portalResult = await acceptSentQuote(
      makeTrx(),
      { kind: 'portal', quoteId: QUOTE_ID, auth: portalAuth },
      { tenantId: TENANT, organizationId: ORG },
      makeDeps(),
    )
    expect(portalResult.orderId).toBe(tokenResult.orderId)
    expect(portalResult.quote.id).toBe(tokenResult.quote.id)
  })
})

describe('finishQuoteAcceptance', () => {
  const originalAdminEmail = process.env.ADMIN_EMAIL

  afterEach(() => {
    if (originalAdminEmail === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = originalAdminEmail
  })

  test('reads the order number in the quote scope and notifies the admin without failing on email errors', async () => {
    process.env.ADMIN_EMAIL = 'admin@example.com'
    mockFindOneWithDecryption.mockResolvedValueOnce({ orderNumber: 'SO-7' })
    mockSendEmail.mockRejectedValueOnce(new Error('smtp down'))
    const forked = {}
    const container = { resolve: jest.fn(() => ({ fork: () => forked })) } as unknown as AppContainer
    const result = await finishQuoteAcceptance(container, { quote: sentQuote() as never, orderId: 'order-1' })
    expect(result).toEqual({ orderId: 'order-1', orderNumber: 'SO-7' })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      forked,
      expect.anything(),
      { id: 'order-1', tenantId: TENANT, deletedAt: null },
      {},
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'admin@example.com', tenantId: TENANT }))
  })
})
