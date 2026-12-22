export {}

import { FiscalPeriod, LedgerAccount } from '../../data/entities'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { bindRequest, type IdempotencyBinding } from '../../lib/idempotency'
import { buildFakeCtx, buildFakeEm } from './support/fakeEntityManager'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const mockEmitLedgerEvent = jest.fn(async () => undefined)
jest.mock('../../events', () => ({
  emitLedgerEvent: (...args: unknown[]) => mockEmitLedgerEvent(...(args as [])),
}))

const ORG = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const CASH_ACCOUNT = '33333333-3333-4333-8333-333333333333'
const REVENUE_ACCOUNT = '44444444-4444-4444-8444-444444444444'
const CURRENCY = '55555555-5555-4555-8555-555555555555'

type Handler = {
  execute: (input: unknown, ctx: unknown) => Promise<{ journalEntryId: string; sequenceNumber: number }>
}

function loadCommand(): Handler {
  let command: unknown
  jest.isolateModules(() => {
    require('../postJournalEntry')
    command = registerCommand.mock.calls.find(([candidate]) => candidate.id === 'ledger.postJournalEntry')?.[0]
  })
  if (!command) throw new Error('ledger.postJournalEntry was not registered')
  return command as Handler
}

const input = () => ({
  organizationId: ORG,
  tenantId: TENANT,
  operationDate: '2026-11-30',
  description: 'Manual entry',
  currencyId: CURRENCY,
  type: 'NORMAL',
  lines: [
    { accountId: CASH_ACCOUNT, debit: '100.00' },
    { accountId: REVENUE_ACCOUNT, credit: '100.00' },
  ],
})

function seed(em: ReturnType<typeof buildFakeEm>) {
  em.seed(FiscalPeriod, {
    id: 'period-open',
    organizationId: ORG,
    tenantId: TENANT,
    startDate: new Date('2026-11-01'),
    endDate: new Date('2026-11-30'),
    isLocked: false,
    deletedAt: null,
  })
  em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
  em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
  em.seed(LedgerAccount, { id: REVENUE_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
}

function acceptReceiptUpdates(em: ReturnType<typeof buildFakeEm>, affectedRows = 1) {
  const original = em.execute.getMockImplementation() as (sql: string, params: unknown[]) => Promise<unknown>
  em.execute.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('ledger_idempotency_receipts')) return { affectedRows }
    return original(sql, params)
  })
}

const receiptCalls = (em: ReturnType<typeof buildFakeEm>) =>
  em.execute.mock.calls.filter(([sql]: [string]) => sql.includes('ledger_idempotency_receipts'))

function boundRequest(operation: IdempotencyBinding['operation']): Request {
  return bindRequest(new Request('http://localhost/api/ledger/journal-entries', { method: 'POST' }), {
    tenantId: TENANT,
    organizationId: ORG,
    receiptId: 'receipt-1',
    attemptId: 'attempt-1',
    operation,
  })
}

describe('ledger.postJournalEntry — manual entry Idempotency-Key receipt', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('completes the receipt in the posting transaction, after the entry is flushed, with the route response body', async () => {
    const command = loadCommand()
    const em = buildFakeEm()
    seed(em)
    acceptReceiptUpdates(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT, request: boundRequest('ledger.journal_entries.post') })

    const result = await command.execute(input(), ctx)

    const calls = receiptCalls(em)
    expect(calls).toHaveLength(1)
    const [, params] = calls[0] as [string, unknown[]]
    expect(params).toEqual([
      201,
      JSON.stringify({ journalEntryId: result.journalEntryId, sequenceNumber: result.sequenceNumber }),
      result.journalEntryId,
      'receipt-1',
      'attempt-1',
      TENANT,
      ORG,
    ])
    const receiptOrder = em.execute.mock.invocationCallOrder[em.execute.mock.calls.indexOf(calls[0])]
    const flushOrder = em.flush.mock.invocationCallOrder[0]
    expect(receiptOrder).toBeGreaterThan(flushOrder)
    expect(em.transactional).toHaveBeenCalledTimes(1)
  })

  it('fails the posting (so its transaction rolls back) when the reservation was reclaimed, and emits no event', async () => {
    const command = loadCommand()
    const em = buildFakeEm()
    seed(em)
    acceptReceiptUpdates(em, 0)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT, request: boundRequest('ledger.journal_entries.post') })

    await expect(command.execute(input(), ctx)).rejects.toMatchObject({ status: 503 })
    expect(mockEmitLedgerEvent).not.toHaveBeenCalled()
  })

  it('leaves a receipt bound to another operation alone (a composing caller completes its own)', async () => {
    const command = loadCommand()
    const em = buildFakeEm()
    seed(em)
    acceptReceiptUpdates(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT, request: boundRequest('ledger.accounts.create') })

    await command.execute(input(), ctx)

    expect(receiptCalls(em)).toHaveLength(0)
  })

  it('touches no receipt for a keyless request (AP/AR posting paths unchanged)', async () => {
    const command = loadCommand()
    const em = buildFakeEm()
    seed(em)
    acceptReceiptUpdates(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await command.execute(input(), ctx)

    expect(receiptCalls(em)).toHaveLength(0)
  })

  it('uses the caller-supplied transaction when composed', async () => {
    const command = loadCommand()
    const em = buildFakeEm()
    seed(em)
    acceptReceiptUpdates(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT, request: boundRequest('ledger.journal_entries.post') })
    const composed = { ...(ctx as Record<string, unknown>), transactionalEm: em }

    await command.execute(input(), composed)

    expect(receiptCalls(em)).toHaveLength(1)
    expect(em.transactional).not.toHaveBeenCalled()
  })
})
