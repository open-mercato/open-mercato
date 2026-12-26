// The posting and reversal errors carry a machine-readable `code` next to the
// unchanged status and message, so a route can map them without matching text.
export {}

import { FiscalPeriod, JournalEntry, JournalEntryLine, LedgerAccount } from '../../data/entities'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { buildFakeCtx, buildFakeEm } from './support/fakeEntityManager'
import { LEDGER_ERROR_CODES, ledgerErrorCodeOf } from '../../lib/ledgerErrorCodes'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const ORG = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const CASH_ACCOUNT = '33333333-3333-4333-8333-333333333333'
const REVENUE_ACCOUNT = '44444444-4444-4444-8444-444444444444'
const CURRENCY = '55555555-5555-4555-8555-555555555555'
const ORIGINAL_ENTRY_ID = '66666666-6666-4666-8666-666666666666'

type ReverseHandler = {
  execute: (input: unknown, ctx: unknown) => Promise<{ journalEntryId: string; sequenceNumber: number }>
}

function loadReverse(): ReverseHandler {
  let command: unknown
  jest.isolateModules(() => {
    require('../reverseJournalEntry')
    command = registerCommand.mock.calls.find(([candidate]) => candidate.id === 'ledger.reverseJournalEntry')?.[0]
  })
  if (!command) throw new Error('[internal] ledger.reverseJournalEntry was not registered')
  return command as ReverseHandler
}

function seedPeriod(em: ReturnType<typeof buildFakeEm>, id: string, start: string, end: string, isLocked: boolean) {
  em.seed(FiscalPeriod, {
    id,
    organizationId: ORG,
    tenantId: TENANT,
    startDate: new Date(start),
    endDate: new Date(end),
    isLocked,
    deletedAt: null,
  })
}

function seedOriginal(em: ReturnType<typeof buildFakeEm>) {
  seedPeriod(em, 'period-jan', '2026-01-01', '2026-01-31', true)
  em.seed(JournalEntry, {
    id: ORIGINAL_ENTRY_ID,
    organizationId: ORG,
    tenantId: TENANT,
    sequenceNumber: 1,
    postedAt: new Date('2026-01-15T00:00:00Z'),
    operationDate: new Date('2026-01-15'),
    documentType: null,
    documentNumber: null,
    documentDate: null,
    description: 'Original entry',
    type: 'NORMAL',
    currencyId: CURRENCY,
    exchangeRate: null,
    referenceType: null,
    referenceId: null,
  })
  for (const [id, accountId, debit, credit] of [
    ['line-cash', CASH_ACCOUNT, '100.00', '0'],
    ['line-revenue', REVENUE_ACCOUNT, '0', '100.00'],
  ] as const) {
    em.seed(JournalEntryLine, {
      id,
      organizationId: ORG,
      tenantId: TENANT,
      journalEntryId: ORIGINAL_ENTRY_ID,
      accountId,
      debit,
      credit,
      currencyId: CURRENCY,
      exchangeRate: '1',
      amountCurrency: '100.00',
      contractorSnapshot: null,
    })
  }
  em.seedSequenceCounter({ organizationId: ORG, tenantId: TENANT }, 2)
  em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
  em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
  em.seed(LedgerAccount, { id: REVENUE_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
}

function reverseInput(journalEntryId: string, operationDate: string) {
  return { organizationId: ORG, tenantId: TENANT, journalEntryId, operationDate }
}

async function rejectionOf(promise: Promise<unknown>): Promise<{ status?: number; body?: Record<string, unknown> }> {
  try {
    await promise
  } catch (err) {
    return err as { status?: number; body?: Record<string, unknown> }
  }
  throw new Error('[internal] expected a rejection')
}

describe('ledger error codes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('a missing entry keeps 404 and its message and adds journal_entry_not_found', async () => {
    const em = buildFakeEm()
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const err = await rejectionOf(loadReverse().execute(reverseInput('99999999-9999-4999-8999-999999999999', '2026-05-15'), ctx))
    expect(err.status).toBe(404)
    expect(err.body).toEqual({ error: 'Journal entry not found.', code: LEDGER_ERROR_CODES.journalEntryNotFound })
  })

  it('a second reversal keeps 409 and adds journal_entry_already_reversed', async () => {
    const em = buildFakeEm()
    seedOriginal(em)
    seedPeriod(em, 'period-may', '2026-05-01', '2026-05-31', false)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const command = loadReverse()
    await command.execute(reverseInput(ORIGINAL_ENTRY_ID, '2026-05-15'), ctx)
    const err = await rejectionOf(command.execute(reverseInput(ORIGINAL_ENTRY_ID, '2026-05-16'), ctx))
    expect(err.status).toBe(409)
    expect(err.body).toEqual({
      error: 'This journal entry has already been reversed.',
      code: LEDGER_ERROR_CODES.journalEntryAlreadyReversed,
    })
  })

  it('reversing a reversal keeps 409 and adds cannot_reverse_reversal', async () => {
    const em = buildFakeEm()
    seedOriginal(em)
    seedPeriod(em, 'period-may', '2026-05-01', '2026-05-31', false)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const command = loadReverse()
    const reversal = await command.execute(reverseInput(ORIGINAL_ENTRY_ID, '2026-05-15'), ctx)
    const err = await rejectionOf(command.execute(reverseInput(reversal.journalEntryId, '2026-05-16'), ctx))
    expect(err.status).toBe(409)
    expect(err.body?.code).toBe(LEDGER_ERROR_CODES.cannotReverseReversal)
    expect(err.body?.error).toMatch(/itself a reversal/i)
  })

  it('a reversal dated before the original keeps 400 and adds reversal_date_before_original', async () => {
    const em = buildFakeEm()
    seedOriginal(em)
    seedPeriod(em, 'period-dec', '2025-12-01', '2025-12-31', false)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const err = await rejectionOf(loadReverse().execute(reverseInput(ORIGINAL_ENTRY_ID, '2025-12-20'), ctx))
    expect(err.status).toBe(400)
    expect(err.body?.code).toBe(LEDGER_ERROR_CODES.reversalDateBeforeOriginal)
    expect(err.body?.error).toMatch(/earlier than the date of the entry/i)
  })

  it('a locked period keeps 422 and adds fiscal_period_locked', async () => {
    const em = buildFakeEm()
    seedOriginal(em)
    seedPeriod(em, 'period-may', '2026-05-01', '2026-05-31', true)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const err = await rejectionOf(loadReverse().execute(reverseInput(ORIGINAL_ENTRY_ID, '2026-05-15'), ctx))
    expect(err.status).toBe(422)
    expect(err.body).toEqual({
      error: 'The fiscal period covering this operation date is locked.',
      code: LEDGER_ERROR_CODES.fiscalPeriodLocked,
    })
  })

  it('a date without a fiscal period keeps 422 and adds no_fiscal_period', async () => {
    const em = buildFakeEm()
    seedOriginal(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const err = await rejectionOf(loadReverse().execute(reverseInput(ORIGINAL_ENTRY_ID, '2026-07-15'), ctx))
    expect(err.status).toBe(422)
    expect(err.body).toEqual({
      error: 'No fiscal period covers this operation date. Create one before posting.',
      code: LEDGER_ERROR_CODES.noFiscalPeriod,
    })
  })

  it('a concurrent second reversal caught by the unique index keeps 409 and adds journal_entry_already_reversed', async () => {
    const em = buildFakeEm({
      throwOnNextFlush: Object.assign(new Error('duplicate key value violates unique constraint "journal_entries_single_reversal_idx"'), {
        code: '23505',
        constraint: 'journal_entries_single_reversal_idx',
      }),
    })
    seedOriginal(em)
    seedPeriod(em, 'period-may', '2026-05-01', '2026-05-31', false)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const err = await rejectionOf(loadReverse().execute(reverseInput(ORIGINAL_ENTRY_ID, '2026-05-15'), ctx))
    expect(err.status).toBe(409)
    expect(err.body).toEqual({
      error: 'This journal entry has already been reversed.',
      code: LEDGER_ERROR_CODES.journalEntryAlreadyReversed,
    })
  })

  it('ledgerErrorCodeOf reads only known codes', () => {
    expect(ledgerErrorCodeOf({ error: 'x', code: 'fiscal_period_locked' })).toBe('fiscal_period_locked')
    expect(ledgerErrorCodeOf({ error: 'x', code: 'something_else' })).toBeNull()
    expect(ledgerErrorCodeOf({ error: 'x' })).toBeNull()
    expect(ledgerErrorCodeOf(null)).toBeNull()
  })
})
