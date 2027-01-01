const invalidateCrudCacheMock = jest.fn(async (..._args: unknown[]) => {})

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args),
}))

const TRANSLATIONS: Record<string, string> = {
  'customer_groups.errors.idempotency_key_mismatch': 'translated idempotency_key_mismatch',
  'customer_groups.errors.invalid_amount': 'translated invalid_amount',
  'customer_groups.errors.invalid_buyer': 'translated invalid_buyer',
  'customer_groups.errors.no_account': 'translated no_account',
  'customer_groups.errors.creditAccountNotFound': 'translated creditAccountNotFound',
  'customer_groups.audit.credit.adjust': 'translated adjust',
  'customer_groups.audit.credit.adjustUndoNote': 'Undo of {entryId}',
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string, params?: Record<string, string>) => {
      const template = TRANSLATIONS[key] ?? fallback ?? key
      return template.replace(/\{(\w+)\}/g, (_match, name: string) => params?.[name] ?? `{${name}}`)
    },
  }),
}))

const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

const emitEventMock = jest.fn(async (..._args: unknown[]) => {})

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => emitEventMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { addMoney, createMoney, moneyEquals, restoreMoney, zeroMoney, type Money } from '@open-mercato/shared/lib/money'
import { CustomerCreditAccount } from '../../data/entities'
import type {
  AdjustCreditInput,
  CreditEntryView,
  PendingCreditEvent,
  TransactionalCustomerCreditService,
} from '../../services/customerCreditService'
import { CREDIT_ACCOUNT_RESOURCE_KIND } from '../creditAccounts'
import {
  adjustCreditCommand,
  creditAdjustServiceErrorToHttp,
  type CreditAdjustCommandResult,
  type CreditAdjustUndoPayload,
} from '../adjustCredit'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const EUR = restoreMoney({ amount: '0', currencyCode: 'EUR', currencyDecimalPlaces: 2 }).currency

function makeAccount(): CustomerCreditAccount {
  return Object.assign(new CustomerCreditAccount(), {
    id: ACCOUNT_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    customerId: CUSTOMER_ID,
    currencyCode: 'EUR',
    creditLimit: Object.assign(new MoneyColumns(), { amount: '1000', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
    isOnHold: false,
    holdReason: null,
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  })
}

type LedgerFake = {
  calls: AdjustCreditInput[]
  entries: CreditEntryView[]
  failWith: unknown
}

function makeLedger(): LedgerFake {
  return { calls: [], entries: [], failWith: null }
}

function makeService(ledger: LedgerFake): TransactionalCustomerCreditService {
  let pending: PendingCreditEvent[] = []
  const adjustCredit = async (input: AdjustCreditInput) => {
    ledger.calls.push(input)
    if (ledger.failWith) throw ledger.failWith
    const existing = ledger.entries.find((entry) => entry.idempotencyKey === input.idempotencyKey)
    if (existing) {
      if (!moneyEquals(existing.amount, input.amount)) {
        throw Object.assign(new Error('[internal] mismatch'), { name: 'CustomerCreditServiceError', code: 'idempotency_key_mismatch' })
      }
      return { entry: existing }
    }
    const exposure = ledger.entries.reduce<Money>((sum, entry) => addMoney(sum, entry.amount), zeroMoney(EUR))
    const entry: CreditEntryView = {
      entryId: `00000000-0000-4000-8000-${String(ledger.entries.length + 1).padStart(12, '0')}`,
      creditAccountId: ACCOUNT_ID,
      entryType: 'adjust',
      amount: input.amount,
      balanceAfter: addMoney(exposure, input.amount),
      idempotencyKey: input.idempotencyKey,
      relatedEntryId: input.relatedEntryId ?? null,
      linkedOrderId: null,
    }
    ledger.entries.push(entry)
    pending.push({
      eventId: 'customer_groups.credit.adjusted',
      payload: { entryId: entry.entryId } as never,
      options: { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    })
    return { entry }
  }
  return {
    adjustCredit,
    drainPendingEvents: () => {
      const drained = pending
      pending = []
      return drained
    },
  } as unknown as TransactionalCustomerCreditService
}

type Harness = {
  ctx: CommandRuntimeContext
  transactionalEm: EntityManager
  factory: jest.Mock
  ledger: LedgerFake
}

function makeHarness(options: {
  ledger?: LedgerFake
  organizationScope?: Record<string, unknown> | null
  auth?: Record<string, unknown>
} = {}): Harness {
  const ledger = options.ledger ?? makeLedger()
  const transactionalEm = { fork: () => transactionalEm } as unknown as EntityManager
  const factory = jest.fn((_em: EntityManager) => makeService(ledger))
  const container = {
    resolve: (name: string) => {
      if (name === 'customerCreditServiceFactory') return factory
      if (name === 'em') return transactionalEm
      throw new Error(`[internal] unexpected resolve ${name}`)
    },
  }
  const ctx = {
    container,
    auth: options.auth ?? { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    organizationScope:
      options.organizationScope === undefined
        ? { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }
        : options.organizationScope,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    transactionalEm,
  } as unknown as CommandRuntimeContext
  return { ctx, transactionalEm, factory, ledger }
}

async function inTransaction<T>(
  harness: Harness,
  run: () => Promise<T>,
  outcome: TransactionOutcome = 'committed',
): Promise<T> {
  const lifetime = beginTransactionLifetime(harness.transactionalEm)
  try {
    return await run()
  } finally {
    await completeTransactionLifetime(harness.transactionalEm, lifetime, outcome)
  }
}

function adjustInput(amount: unknown, extra: Record<string, unknown> = {}) {
  return { creditAccountId: ACCOUNT_ID, amount, note: 'Payment received', ...extra } as never
}

async function runExecute(harness: Harness, input: unknown, outcome: TransactionOutcome = 'committed') {
  return inTransaction(harness, async () => adjustCreditCommand.execute(input as never, harness.ctx), outcome)
}

async function buildLogFor(harness: Harness, input: unknown, result: CreditAdjustCommandResult) {
  return adjustCreditCommand.buildLog!({ input: input as never, result, ctx: harness.ctx, snapshots: {} } as never)
}

function logEntryFor(log: { payload?: unknown } | null | undefined) {
  return { commandPayload: { __redoInput: {}, ...((log?.payload as Record<string, unknown>) ?? {}) } } as never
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

beforeEach(() => {
  findOneWithDecryptionMock.mockReset()
  findOneWithDecryptionMock.mockResolvedValue(makeAccount())
  invalidateCrudCacheMock.mockClear()
  emitEventMock.mockClear()
})

describe('customer_groups.credit.adjust', () => {
  it.each(['undo', 'redo'] as const)('checks current adjustment authority before %s', async (operation) => {
    const harness = makeHarness()
    const rbac = { userHasAllFeatures: jest.fn(async () => false) }
    const resolve = harness.ctx.container.resolve.bind(harness.ctx.container)
    harness.ctx.container.resolve = ((name: string) => name === 'rbacService' ? rbac : resolve(name)) as typeof harness.ctx.container.resolve
    const replay = {
      operation,
      input: adjustInput({ amount: '10', currencyCode: 'EUR' }),
      ctx: harness.ctx,
      logEntry: { tenantId: TENANT_ID, organizationId: ORG_ID },
    } as Parameters<NonNullable<typeof adjustCreditCommand.authorizeReplay>>[0]
    await expect(adjustCreditCommand.authorizeReplay!(replay)).rejects.toMatchObject({ status: 403 })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['customer_groups.credit.adjust'], {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(harness.ledger.calls).toHaveLength(0)
    expect(emitEventMock).not.toHaveBeenCalled()
    expect(invalidateCrudCacheMock).not.toHaveBeenCalled()
    rbac.userHasAllFeatures.mockResolvedValue(true)
    await expect(adjustCreditCommand.authorizeReplay!(replay)).resolves.toBeUndefined()
  })

  it('is an undoable, atomic command with a redo handler and declarative replayAuthorization', () => {
    expect(adjustCreditCommand.id).toBe('customer_groups.credit.adjust')
    expect(adjustCreditCommand.isUndoable).toBe(true)
    expect(adjustCreditCommand.replayAuthorization).toEqual({
      features: ['customer_groups.credit.adjust'],
    })
    expect(adjustCreditCommand.atomicWrite).toBe(true)
    expect(adjustCreditCommand.atomicReplay).toBe(true)
    expect(typeof adjustCreditCommand.redo).toBe('function')
  })

  it('prefers transactional RBAC in authorizeReplay when available', async () => {
    const harness = makeHarness()
    const userHasAllFeaturesWithEntityManager = jest.fn(async () => false)
    const userHasAllFeatures = jest.fn(async () => true)
    const resolve = harness.ctx.container.resolve.bind(harness.ctx.container)
    harness.ctx.container.resolve = ((name: string) =>
      name === 'rbacService' ? { userHasAllFeaturesWithEntityManager, userHasAllFeatures } : resolve(name)
    ) as typeof harness.ctx.container.resolve
    await expect(
      adjustCreditCommand.authorizeReplay!({
        operation: 'undo',
        input: adjustInput({ amount: '10', currencyCode: 'EUR' }),
        ctx: harness.ctx,
        logEntry: { tenantId: TENANT_ID, organizationId: ORG_ID },
      } as Parameters<NonNullable<typeof adjustCreditCommand.authorizeReplay>>[0]),
    ).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      harness.transactionalEm,
      USER_ID,
      ['customer_groups.credit.adjust'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('posts through the factory service bound to the command transaction and namespaces a client key', async () => {
    const harness = makeHarness()
    const result = await runExecute(harness, adjustInput({ amount: '150.00', currencyCode: 'eur' }, { idempotencyKey: 'K1' }))

    expect(harness.factory).toHaveBeenCalledWith(harness.transactionalEm)
    expect(harness.ledger.calls).toHaveLength(1)
    const call = harness.ledger.calls[0]
    expect(call.idempotencyKey).toBe('adjust:client:K1')
    expect(call.scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(call.buyer).toEqual({ customerId: CUSTOMER_ID })
    expect(call.note).toBe('Payment received')
    expect(call.relatedEntryId).toBeUndefined()
    expect(moneyEquals(call.amount, createMoney('150', EUR))).toBe(true)
    expect(result.entry).toEqual(
      expect.objectContaining({
        creditAccountId: ACCOUNT_ID,
        entryType: 'adjust',
        amount: { amount: '150', currencyCode: 'EUR' },
        balanceAfter: { amount: '150', currencyCode: 'EUR' },
        idempotencyKey: 'adjust:client:K1',
        relatedEntryId: null,
      }),
    )
  })

  it('mints an adjust:auto key without a client key', async () => {
    const harness = makeHarness()
    await runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' }))

    expect(harness.ledger.calls[0].idempotencyKey).toMatch(/^adjust:auto:[0-9a-f-]{36}$/)
  })

  it('accepts a negative amount and lets exposure go below zero', async () => {
    const harness = makeHarness()
    const result = await runExecute(harness, adjustInput({ amount: '-50', currencyCode: 'EUR' }))

    expect(result.entry.amount).toEqual({ amount: '-50', currencyCode: 'EUR' })
    expect(result.entry.balanceAfter).toEqual({ amount: '-50', currencyCode: 'EUR' })
  })

  it.each([
    ['another currency', { amount: '10', currencyCode: 'USD' }],
    ['more decimals than the account precision', { amount: '10.005', currencyCode: 'EUR' }],
    ['zero', { amount: '0', currencyCode: 'EUR' }],
    ['a JSON number', 150],
    ['a JSON number amount', { amount: 150, currencyCode: 'EUR' }],
  ])('answers 400 invalid_amount for %s without calling the service', async (_label, amount) => {
    const harness = makeHarness()
    const body = await expectHttpError(runExecute(harness, adjustInput(amount)), 400, 'invalid_amount')

    expect(body.error).toBe('translated invalid_amount')
    expect(harness.ledger.calls).toHaveLength(0)
  })

  it.each([
    ['idempotency_key_mismatch', 409],
    ['invalid_amount', 400],
    ['invalid_buyer', 400],
    ['no_account', 422],
  ])('maps a service error %s recognised by shape to %i with a translated message', async (code, status) => {
    const harness = makeHarness()
    harness.ledger.failWith = { name: 'CustomerCreditServiceError', code, message: `[internal] ${code}` }
    const body = await expectHttpError(runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' })), status, code)

    expect(body.error).toBe(`translated ${code}`)
  })

  it('rethrows a service error outside the adjust table and any other error', async () => {
    const harness = makeHarness()
    const settleError = { name: 'CustomerCreditServiceError', code: 'settle_exceeds_reservation', message: 'x' }
    harness.ledger.failWith = settleError
    await expect(runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' }))).rejects.toBe(settleError)

    const lookalike = { name: 'Error', code: 'no_account' }
    expect(creditAdjustServiceErrorToHttp(lookalike, (key) => key)).toBeNull()
  })

  it('emits credit.adjusted and flushes the account cache only after the commit', async () => {
    const harness = makeHarness()
    const lifetime = beginTransactionLifetime(harness.transactionalEm)
    try {
      await adjustCreditCommand.execute(adjustInput({ amount: '10', currencyCode: 'EUR' }), harness.ctx)
      expect(emitEventMock).not.toHaveBeenCalled()
      expect(invalidateCrudCacheMock).not.toHaveBeenCalled()
    } finally {
      await completeTransactionLifetime(harness.transactionalEm, lifetime, 'committed')
    }

    expect(emitEventMock).toHaveBeenCalledTimes(1)
    expect(emitEventMock).toHaveBeenCalledWith(
      'customer_groups.credit.adjusted',
      expect.objectContaining({ entryId: harness.ledger.entries[0].entryId }),
      { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(invalidateCrudCacheMock).toHaveBeenCalledTimes(1)
    expect(invalidateCrudCacheMock).toHaveBeenCalledWith(
      harness.ctx.container,
      CREDIT_ACCOUNT_RESOURCE_KIND,
      { id: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      TENANT_ID,
      'command:customer_groups.credit.adjust:execute',
    )
  })

  it('emits nothing and keeps the cache when the command transaction rolls back', async () => {
    const harness = makeHarness()
    await runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' }), 'rolled_back')

    expect(emitEventMock).not.toHaveBeenCalled()
    expect(invalidateCrudCacheMock).not.toHaveBeenCalled()
  })

  it('returns the original entry and emits nothing when a client key is replayed', async () => {
    const harness = makeHarness()
    const first = await runExecute(harness, adjustInput({ amount: '25', currencyCode: 'EUR' }, { idempotencyKey: 'K2' }))
    emitEventMock.mockClear()
    const replay = await runExecute(harness, adjustInput({ amount: '25.00', currencyCode: 'EUR' }, { idempotencyKey: 'K2' }))

    expect(replay.entry.entryId).toBe(first.entry.entryId)
    expect(harness.ledger.entries).toHaveLength(1)
    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('takes createdByUserId from the session and ignores an api-key or non-uuid subject', async () => {
    const harness = makeHarness()
    await runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' }))
    expect(harness.ledger.calls[0].createdByUserId).toBe(USER_ID)

    const apiKey = makeHarness({ auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true } })
    await runExecute(apiKey, adjustInput({ amount: '10', currencyCode: 'EUR' }))
    expect(apiKey.ledger.calls[0].createdByUserId).toBeNull()

    const odd = makeHarness({ auth: { sub: 'api_key:abc', tenantId: TENANT_ID, orgId: ORG_ID } })
    await runExecute(odd, adjustInput({ amount: '10', currencyCode: 'EUR' }))
    expect(odd.ledger.calls[0].createdByUserId).toBeNull()
  })

  it('answers 404 for an account outside the caller scope and filters by tenant and organization', async () => {
    const harness = makeHarness()
    findOneWithDecryptionMock.mockResolvedValue(null)
    const body = await expectHttpError(runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' })), 404)

    expect(body.error).toBe('translated creditAccountNotFound')
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toEqual({
      id: ACCOUNT_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
      organizationId: { $in: [ORG_ID] },
    })
    expect(harness.ledger.calls).toHaveLength(0)
  })

  it('answers 404 without a lookup when the organization scope is explicitly empty or rejected', async () => {
    for (const organizationScope of [
      { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID },
      { selectedId: OTHER_ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID, selectionRejected: true },
    ]) {
      findOneWithDecryptionMock.mockClear()
      const harness = makeHarness({ organizationScope })
      await expectHttpError(runExecute(harness, adjustInput({ amount: '10', currencyCode: 'EUR' })), 404)
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    }
  })

  it('logs the entry against the credit account with a MoneySnapshot undo payload', async () => {
    const harness = makeHarness()
    const input = adjustInput({ amount: '150', currencyCode: 'EUR' })
    const result = await runExecute(harness, input)
    const log = await buildLogFor(harness, input, result)

    expect(log).toEqual({
      actionLabel: 'translated adjust',
      resourceKind: 'customer_groups.credit_account',
      resourceId: ACCOUNT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      snapshotAfter: result.entry,
      payload: {
        undo: {
          creditAccountId: ACCOUNT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          customerId: CUSTOMER_ID,
          entryId: result.entry.entryId,
          amount: { amount: '150', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        } satisfies CreditAdjustUndoPayload,
      },
    })
  })

  it('undo appends the negated entry linked to the original under undo:<entryId>', async () => {
    const harness = makeHarness()
    const input = adjustInput({ amount: '150', currencyCode: 'EUR' })
    const result = await runExecute(harness, input)
    const log = await buildLogFor(harness, input, result)
    emitEventMock.mockClear()
    invalidateCrudCacheMock.mockClear()

    await inTransaction(harness, async () => adjustCreditCommand.undo!({ input, ctx: harness.ctx, logEntry: logEntryFor(log) }))

    expect(harness.ledger.calls).toHaveLength(2)
    const reversal = harness.ledger.calls[1]
    expect(moneyEquals(reversal.amount, createMoney('-150', EUR))).toBe(true)
    expect(reversal.idempotencyKey).toBe(`undo:${result.entry.entryId}`)
    expect(reversal.relatedEntryId).toBe(result.entry.entryId)
    expect(reversal.note).toBe(`Undo of ${result.entry.entryId}`)
    expect(reversal.scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(reversal.createdByUserId).toBe(USER_ID)
    expect(harness.ledger.entries).toHaveLength(2)
    expect(emitEventMock).toHaveBeenCalledTimes(1)
    expect(invalidateCrudCacheMock).toHaveBeenCalledWith(
      harness.ctx.container,
      CREDIT_ACCOUNT_RESOURCE_KIND,
      { id: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      TENANT_ID,
      'command:customer_groups.credit.adjust:undo',
    )
  })

  it('writes no second reversal when the log of a replayed adjust is undone too', async () => {
    const harness = makeHarness()
    const input = adjustInput({ amount: '40', currencyCode: 'EUR' }, { idempotencyKey: 'K3' })
    const first = await runExecute(harness, input)
    const replay = await runExecute(harness, input)
    const firstLog = await buildLogFor(harness, input, first)
    const replayLog = await buildLogFor(harness, input, replay)

    await inTransaction(harness, async () => adjustCreditCommand.undo!({ input, ctx: harness.ctx, logEntry: logEntryFor(firstLog) }))
    emitEventMock.mockClear()
    await inTransaction(harness, async () => adjustCreditCommand.undo!({ input, ctx: harness.ctx, logEntry: logEntryFor(replayLog) }))

    expect(harness.ledger.entries).toHaveLength(2)
    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('undo answers the §9.2 status when the account is gone', async () => {
    const harness = makeHarness()
    const input = adjustInput({ amount: '10', currencyCode: 'EUR' })
    const result = await runExecute(harness, input)
    const log = await buildLogFor(harness, input, result)
    harness.ledger.failWith = { name: 'CustomerCreditServiceError', code: 'no_account', message: '[internal] gone' }

    await expectHttpError(
      inTransaction(harness, async () => adjustCreditCommand.undo!({ input, ctx: harness.ctx, logEntry: logEntryFor(log) })),
      422,
      'no_account',
    )
  })

  it('undo refuses a log from another organization', async () => {
    const harness = makeHarness()
    const log = {
      payload: {
        undo: {
          creditAccountId: ACCOUNT_ID,
          tenantId: TENANT_ID,
          organizationId: OTHER_ORG_ID,
          customerId: CUSTOMER_ID,
          entryId: '00000000-0000-4000-8000-000000000001',
          amount: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        },
      },
    }

    await expect(
      adjustCreditCommand.undo!({ input: adjustInput({}), ctx: harness.ctx, logEntry: logEntryFor(log) }),
    ).rejects.toBeTruthy()
    expect(harness.ledger.calls).toHaveLength(0)
  })

  it('redo posts a new entry under a fresh auto key even when the original had a client key', async () => {
    const harness = makeHarness()
    const input = adjustInput({ amount: '150', currencyCode: 'EUR' }, { idempotencyKey: 'K4' })
    const original = await runExecute(harness, input)
    const log = await buildLogFor(harness, input, original)
    await inTransaction(harness, async () => adjustCreditCommand.undo!({ input, ctx: harness.ctx, logEntry: logEntryFor(log) }))
    invalidateCrudCacheMock.mockClear()

    const redone = await inTransaction(harness, async () =>
      adjustCreditCommand.redo!({ input, ctx: harness.ctx, logEntry: logEntryFor(log) }),
    )

    expect(redone.entry.entryId).not.toBe(original.entry.entryId)
    expect(redone.entry.idempotencyKey).toMatch(/^adjust:auto:[0-9a-f-]{36}$/)
    expect(redone.entry.amount).toEqual({ amount: '150', currencyCode: 'EUR' })
    expect(redone.entry.balanceAfter).toEqual({ amount: '150', currencyCode: 'EUR' })
    expect(harness.ledger.entries).toHaveLength(3)
    expect(invalidateCrudCacheMock).toHaveBeenCalledWith(
      harness.ctx.container,
      CREDIT_ACCOUNT_RESOURCE_KIND,
      { id: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      TENANT_ID,
      'command:customer_groups.credit.adjust:redo',
    )
  })
})
