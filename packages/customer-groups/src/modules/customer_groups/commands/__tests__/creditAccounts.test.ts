const invalidateCrudCacheMock = jest.fn(async (..._args: unknown[]) => {})

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { beginTransactionLifetime, completeTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { CustomerCreditAccount } from '../../data/entities'
import {
  CREDIT_ACCOUNT_RESOURCE_KIND,
  updateCreditAccountCommand,
  type CreditAccountSnapshot,
} from '../creditAccounts'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const UPDATED_AT = new Date('2026-12-01T10:00:00.000Z')

function makeColumns(amount: string, currencyCode = 'EUR', currencyDecimalPlaces = 2): MoneyColumns {
  return Object.assign(new MoneyColumns(), { amount, currencyCode, currencyDecimalPlaces })
}

function makeAccount(overrides: Partial<CustomerCreditAccount> = {}): CustomerCreditAccount {
  const account = new CustomerCreditAccount()
  Object.assign(account, {
    id: ACCOUNT_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    customerId: CUSTOMER_ID,
    currencyCode: 'EUR',
    creditLimit: makeColumns('1000'),
    isOnHold: false,
    holdReason: null,
    updatedByUserId: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: UPDATED_AT,
    deletedAt: null,
    ...overrides,
  })
  return account
}

type Harness = {
  ctx: CommandRuntimeContext
  flush: jest.Mock
  markOrmEntityChange: jest.Mock
}

function makeHarness(options: { request?: Request; organizationIds?: string[] } = {}): Harness {
  const flush = jest.fn(async () => {})
  const markOrmEntityChange = jest.fn()
  const em = { fork: () => em, flush }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return { markOrmEntityChange }
      throw new Error(`[internal] unexpected resolve ${name}`)
    },
  }
  const ctx = {
    container,
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    organizationScope: {
      selectedId: ORG_ID,
      filterIds: options.organizationIds ?? [ORG_ID],
      allowedIds: options.organizationIds ?? [ORG_ID],
      tenantId: TENANT_ID,
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: options.organizationIds ?? [ORG_ID],
    request: options.request,
  } as unknown as CommandRuntimeContext
  return { ctx, flush, markOrmEntityChange }
}

async function expectHttpError(promise: Promise<unknown>, status: number, code?: string): Promise<Record<string, unknown>> {
  try {
    await promise
  } catch (err) {
    expect(isCrudHttpError(err)).toBe(true)
    const httpError = err as { status: number; body: Record<string, unknown> }
    expect(httpError.status).toBe(status)
    if (code) expect(httpError.body.code).toBe(code)
    return httpError.body
  }
  throw new Error('[internal] expected the command to throw')
}

async function runUpdate(input: Record<string, unknown>, harness: Harness, account: CustomerCreditAccount) {
  findOneWithDecryptionMock.mockResolvedValue(account)
  const before = await updateCreditAccountCommand.prepare!(input as never, harness.ctx)
  const result = await updateCreditAccountCommand.execute(input as never, harness.ctx)
  const after = await updateCreditAccountCommand.captureAfter!(input as never, result, harness.ctx)
  const log = await updateCreditAccountCommand.buildLog!({
    input: input as never,
    result,
    ctx: harness.ctx,
    snapshots: { before: (before as { before?: unknown }).before, after },
  } as never)
  return { result, before, after, log }
}

beforeEach(() => {
  findOneWithDecryptionMock.mockReset()
  invalidateCrudCacheMock.mockClear()
})

describe('customer_groups.credit_account.update', () => {
  it('derives the CRUD resource kind from the command id', () => {
    expect(CREDIT_ACCOUNT_RESOURCE_KIND).toBe('customer.groups.credit.account')
  })

  it('records before and after values in the audit log and refreshes the index and cache', async () => {
    const harness = makeHarness()
    const account = makeAccount()
    const { log } = await runUpdate(
      { id: ACCOUNT_ID, creditLimit: { amount: '2500.50', currencyCode: 'EUR' } },
      harness,
      account,
    )

    expect(account.creditLimit).toMatchObject({ amount: '2500.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 })
    expect(harness.flush).toHaveBeenCalledTimes(1)
    expect(harness.markOrmEntityChange).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'updated', indexer: { entityType: 'customer_groups:customer_credit_account' } }),
    )
    expect(invalidateCrudCacheMock).toHaveBeenCalledWith(
      harness.ctx.container,
      'customer.groups.credit.account',
      { id: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      TENANT_ID,
      expect.stringContaining('execute'),
    )
    expect(log).toMatchObject({
      actionLabel: 'Update credit account',
      resourceKind: 'customer_groups.credit_account',
      resourceId: ACCOUNT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const snapshotBefore = (log as { snapshotBefore: CreditAccountSnapshot }).snapshotBefore
    const snapshotAfter = (log as { snapshotAfter: CreditAccountSnapshot }).snapshotAfter
    expect(snapshotBefore.creditLimit).toEqual({ amount: '1000', currencyCode: 'EUR', currencyDecimalPlaces: 2 })
    expect(snapshotAfter.creditLimit).toEqual({ amount: '2500.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 })
    expect((log as { changes: Record<string, unknown> }).changes).toHaveProperty('creditLimit')
  })

  it('takes updatedByUserId from the session, never from the body', async () => {
    const harness = makeHarness()
    const account = makeAccount()
    await runUpdate(
      { id: ACCOUNT_ID, isOnHold: false, updatedByUserId: '66666666-6666-4666-8666-666666666666' },
      harness,
      account,
    )
    expect(account.updatedByUserId).toBe(USER_ID)
  })

  it('changes none of customerId, currencyCode or organizationId when the body carries them', async () => {
    const harness = makeHarness()
    const account = makeAccount()
    await runUpdate(
      {
        id: ACCOUNT_ID,
        customerId: '77777777-7777-4777-8777-777777777777',
        currencyCode: 'USD',
        organizationId: OTHER_ORG_ID,
        tenantId: OTHER_ORG_ID,
        creditLimit: { amount: '10.00', currencyCode: 'EUR' },
      },
      harness,
      account,
    )
    expect(account.customerId).toBe(CUSTOMER_ID)
    expect(account.currencyCode).toBe('EUR')
    expect(account.organizationId).toBe(ORG_ID)
    expect(account.tenantId).toBe(TENANT_ID)
  })

  it('answers invalid_amount for another currency, a JSON number, a negative amount or 10.005 on a 2-dp account', async () => {
    for (const creditLimit of [
      { amount: '10.00', currencyCode: 'USD' },
      { amount: 10, currencyCode: 'EUR' },
      { amount: '-1.00', currencyCode: 'EUR' },
      { amount: '10.005', currencyCode: 'EUR' },
    ]) {
      const harness = makeHarness()
      const account = makeAccount()
      findOneWithDecryptionMock.mockResolvedValue(account)
      await expectHttpError(
        updateCreditAccountCommand.execute({ id: ACCOUNT_ID, creditLimit } as never, harness.ctx),
        400,
        'invalid_amount',
      )
      expect(harness.flush).not.toHaveBeenCalled()
      expect(account.creditLimit.amount).toBe('1000')
    }
  })

  it('answers 404 for an account the caller scope cannot see and filters the lookup by tenant and organization', async () => {
    const harness = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(null)
    const body = await expectHttpError(
      updateCreditAccountCommand.execute({ id: ACCOUNT_ID, isOnHold: false } as never, harness.ctx),
      404,
    )
    expect(body.error).toBe('Credit account not found.')
    const where = findOneWithDecryptionMock.mock.calls[0]?.[2] as Record<string, unknown>
    expect(where).toMatchObject({ id: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: { $in: [ORG_ID] }, deletedAt: null })
  })

  it('answers the optimistic-lock 409 when the request carries a stale version', async () => {
    const request = new Request('http://localhost/api/customer_groups/customer-groups/credit-accounts', {
      method: 'PUT',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-11-30T10:00:00.000Z' },
    })
    const harness = makeHarness({ request })
    findOneWithDecryptionMock.mockResolvedValue(makeAccount())
    await expectHttpError(
      updateCreditAccountCommand.execute({ id: ACCOUNT_ID, isOnHold: false } as never, harness.ctx),
      409,
    )
    expect(harness.flush).not.toHaveBeenCalled()
  })

  it('passes with the current version in the lock header', async () => {
    const request = new Request('http://localhost/api/customer_groups/customer-groups/credit-accounts', {
      method: 'PUT',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: UPDATED_AT.toISOString() },
    })
    const harness = makeHarness({ request })
    findOneWithDecryptionMock.mockResolvedValue(makeAccount())
    await expect(
      updateCreditAccountCommand.execute({ id: ACCOUNT_ID, isOnHold: false } as never, harness.ctx),
    ).resolves.toEqual({ creditAccountId: ACCOUNT_ID })
  })

  it('validates the merged state: holdReason stays required while the account is on hold', async () => {
    const harness = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(makeAccount())
    const body = await expectHttpError(
      updateCreditAccountCommand.execute({ id: ACCOUNT_ID, isOnHold: true } as never, harness.ctx),
      400,
    )
    expect(body.error).toBe('A hold reason is required while the account is on hold.')

    const heldAccount = makeAccount({ isOnHold: true, holdReason: 'Overdue invoices' })
    findOneWithDecryptionMock.mockResolvedValue(heldAccount)
    await expectHttpError(
      updateCreditAccountCommand.execute({ id: ACCOUNT_ID, holdReason: '' } as never, harness.ctx),
      400,
    )

    const limitOnlyAccount = makeAccount({ isOnHold: true, holdReason: 'Overdue invoices' })
    findOneWithDecryptionMock.mockResolvedValue(limitOnlyAccount)
    await updateCreditAccountCommand.execute(
      { id: ACCOUNT_ID, creditLimit: { amount: '50.00', currencyCode: 'EUR' } } as never,
      harness.ctx,
    )
    expect(limitOnlyAccount.holdReason).toBe('Overdue invoices')
    expect(limitOnlyAccount.isOnHold).toBe(true)
  })

  it('clears hold_reason when the hold is turned off', async () => {
    const harness = makeHarness()
    const account = makeAccount({ isOnHold: true, holdReason: 'Overdue invoices' })
    findOneWithDecryptionMock.mockResolvedValue(account)
    await updateCreditAccountCommand.execute({ id: ACCOUNT_ID, isOnHold: false } as never, harness.ctx)
    expect(account.isOnHold).toBe(false)
    expect(account.holdReason).toBeNull()
  })

  it('undo restores the previous limit and hold values', async () => {
    const harness = makeHarness()
    const account = makeAccount()
    const { log } = await runUpdate(
      {
        id: ACCOUNT_ID,
        creditLimit: { amount: '200.00', currencyCode: 'EUR' },
        isOnHold: true,
        holdReason: 'Overdue invoices',
      },
      harness,
      account,
    )
    expect(account.isOnHold).toBe(true)
    invalidateCrudCacheMock.mockClear()

    findOneWithDecryptionMock.mockResolvedValue(account)
    await updateCreditAccountCommand.undo!({
      input: {} as never,
      ctx: harness.ctx,
      logEntry: { commandPayload: (log as { payload: unknown }).payload } as never,
    })

    expect(account.creditLimit).toMatchObject({ amount: '1000', currencyCode: 'EUR', currencyDecimalPlaces: 2 })
    expect(account.isOnHold).toBe(false)
    expect(account.holdReason).toBeNull()
    expect(invalidateCrudCacheMock).toHaveBeenCalledWith(
      harness.ctx.container,
      'customer.groups.credit.account',
      expect.objectContaining({ id: ACCOUNT_ID }),
      TENANT_ID,
      expect.stringContaining('undo'),
    )
    const undoWhere = findOneWithDecryptionMock.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(undoWhere).toMatchObject({ id: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('undo answers 409 when the account changed after the logged edit', async () => {
    const harness = makeHarness()
    const account = makeAccount()
    const { log } = await runUpdate(
      { id: ACCOUNT_ID, creditLimit: { amount: '200.00', currencyCode: 'EUR' } },
      harness,
      account,
    )
    const changedAccount = makeAccount({
      creditLimit: makeColumns('300'),
      updatedAt: new Date('2026-12-02T10:00:00.000Z'),
    })
    findOneWithDecryptionMock.mockResolvedValue(changedAccount)
    harness.flush.mockClear()
    await expectHttpError(
      updateCreditAccountCommand.undo!({
        input: {} as never,
        ctx: harness.ctx,
        logEntry: { commandPayload: (log as { payload: unknown }).payload } as never,
      }),
      409,
    )
    expect(changedAccount.creditLimit.amount).toBe('300')
    expect(harness.flush).not.toHaveBeenCalled()
  })
})

describe('credit account denied organization scope', () => {
  it('does not regain the home organization when the resolved scope is explicitly empty', async () => {
    const harness = makeHarness({ organizationIds: [] })
    await expectHttpError(updateCreditAccountCommand.execute({ id: ACCOUNT_ID }, harness.ctx), 404)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(harness.flush).not.toHaveBeenCalled()
  })

  it('does not regain the home organization when selection was rejected', async () => {
    const harness = makeHarness()
    harness.ctx.organizationScope = { ...harness.ctx.organizationScope!, selectionRejected: true }
    await expectHttpError(updateCreditAccountCommand.execute({ id: ACCOUNT_ID }, harness.ctx), 404)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })
})


it.each(['committed', 'rolled_back'] as const)('publishes credit side effects only after a committed transaction (%s)', async (outcome) => {
  const harness = makeHarness()
  const account = makeAccount()
  findOneWithDecryptionMock.mockResolvedValue(account)
  const transactionalEm = { flush: harness.flush } as unknown as EntityManager
  harness.ctx.transactionalEm = transactionalEm
  const lifetime = beginTransactionLifetime(transactionalEm)
  try {
    await updateCreditAccountCommand.execute({ id: ACCOUNT_ID, isOnHold: false }, harness.ctx)
    expect(harness.markOrmEntityChange).not.toHaveBeenCalled()
    expect(invalidateCrudCacheMock).not.toHaveBeenCalled()
  } finally {
    await completeTransactionLifetime(transactionalEm, lifetime, outcome)
  }
  expect(harness.markOrmEntityChange).toHaveBeenCalledTimes(outcome === 'committed' ? 1 : 0)
  expect(invalidateCrudCacheMock).toHaveBeenCalledTimes(outcome === 'committed' ? 1 : 0)
})
