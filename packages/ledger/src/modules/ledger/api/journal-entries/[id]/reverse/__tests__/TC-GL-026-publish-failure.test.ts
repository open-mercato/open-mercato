import { FiscalPeriod, JournalEntry, JournalEntryLine, LedgerAccount } from '../../../../../data/entities'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { buildFakeEm } from '../../../../../commands/__tests__/support/fakeEntityManager'

const registerCommand = jest.fn()
const mockLogError = jest.fn()
const mockReportError = jest.fn()
const mockEmit = jest.fn()
const mockAfterSuccess = jest.fn()
const queueError = new Error('queue unavailable')
const holder: { em: ReturnType<typeof buildFakeEm> | null } = { em: null }

const ORG = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const CASH = '33333333-3333-4333-8333-333333333333'
const REVENUE = '44444444-4444-4444-8444-444444444444'
const PLN = '55555555-5555-4555-8555-555555555555'
const ENTRY_ID = '66666666-6666-4666-8666-666666666666'

jest.mock('@open-mercato/shared/lib/commands', () => ({ registerCommand }))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/logger')
  return {
    ...actual,
    createLogger: (namespace: string) => namespace === 'ledger:posting'
      ? { error: mockLogError }
      : actual.createLogger(namespace),
  }
})

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../../../../../events', () => ({
  emitLedgerEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: TENANT, orgId: ORG }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: ORG, tenantId: TENANT, filterIds: [ORG], allowedIds: [ORG] }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: async () => ({ ok: true, runAfterSuccess: mockAfterSuccess }),
}))

jest.mock('../../../../../lib/accountBalances', () => ({
  readSnapshotUtcDay: async () => '2026-05-15',
}))

type ReverseHandler = { execute: (input: unknown, ctx: unknown) => Promise<unknown> }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const dataEngine = { markOrmEntityChange: jest.fn(), emitEvent: jest.fn() }
    return {
      resolve: (name: string) => {
        if (name === 'em') return holder.em
        if (name === 'dataEngine') return dataEngine
        if (name === 'commandBus') {
          return {
            execute: async (id: string, options: { input: unknown; ctx: unknown }) => {
              const command = registerCommand.mock.calls.find(([candidate]) => candidate.id === id)?.[0] as ReverseHandler | undefined
              if (!command) throw new Error(`${id} was not registered`)
              return { result: await command.execute(options.input, options.ctx) }
            },
          }
        }
        return undefined
      },
    }
  },
}))

require('../../../../../commands/reverseJournalEntry')
import { POST } from '../route'

function seedLedger(em: ReturnType<typeof buildFakeEm>) {
  em.seed(FiscalPeriod, {
    id: 'period-january',
    organizationId: ORG,
    tenantId: TENANT,
    startDate: new Date('2026-01-01'),
    endDate: new Date('2026-01-31'),
    isLocked: true,
    deletedAt: null,
  })
  em.seed(FiscalPeriod, {
    id: 'period-may',
    organizationId: ORG,
    tenantId: TENANT,
    startDate: new Date('2026-05-01'),
    endDate: new Date('2026-05-31'),
    isLocked: false,
    deletedAt: null,
  })
  em.seed(JournalEntry, {
    id: ENTRY_ID,
    organizationId: ORG,
    tenantId: TENANT,
    sequenceNumber: 1,
    postedAt: new Date('2026-01-15T00:00:00Z'),
    operationDate: new Date('2026-01-15'),
    documentType: null,
    documentNumber: null,
    documentDate: null,
    description: 'Manual entry',
    type: 'NORMAL',
    currencyId: PLN,
    exchangeRate: null,
    referenceType: null,
    referenceId: null,
  })
  for (const [id, accountId, debit, credit] of [['line-cash', CASH, '100.00', '0'], ['line-revenue', REVENUE, '0', '100.00']]) {
    em.seed(JournalEntryLine, {
      id,
      organizationId: ORG,
      tenantId: TENANT,
      journalEntryId: ENTRY_ID,
      accountId,
      debit,
      credit,
      currencyId: PLN,
      exchangeRate: '1',
      amountCurrency: '100.00',
      contractorSnapshot: null,
    })
  }
  em.seedSequenceCounter({ organizationId: ORG, tenantId: TENANT }, 2)
  em.seed(Currency, { id: PLN, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
  em.seed(LedgerAccount, { id: CASH, organizationId: ORG, tenantId: TENANT, deletedAt: null })
  em.seed(LedgerAccount, { id: REVENUE, organizationId: ORG, tenantId: TENANT, deletedAt: null })
}

function reverse() {
  return POST(new Request(`http://localhost/api/ledger/journal-entries/${ENTRY_ID}/reverse`, { method: 'POST', body: '{}' }), {
    params: Promise.resolve({ id: ENTRY_ID }),
  })
}

describe('TC-GL-026: the reversal route when publishing the posted event fails', () => {
  beforeEach(() => {
    mockLogError.mockReset()
    mockReportError.mockReset()
    mockEmit.mockReset()
    mockAfterSuccess.mockReset()
    holder.em = buildFakeEm()
    seedLedger(holder.em)
  })

  it('answers 201 with the committed reversal and reports the failed publication', async () => {
    mockEmit.mockRejectedValueOnce(queueError)

    const response = await reverse()

    expect(response.status).toBe(201)
    const body = await response.json() as { journalEntryId: string; sequenceNumber: number; reversedEntryId: string; operationDate: string }
    expect(body).toMatchObject({ sequenceNumber: 2, reversedEntryId: ENTRY_ID, operationDate: '2026-05-15' })
    const reversal = (holder.em!.tables.get('JournalEntry') ?? []).find((entry) => entry.id === body.journalEntryId)
    expect(reversal).toMatchObject({ type: 'REVERSAL', referenceType: 'journal_entry', referenceId: ENTRY_ID })
    expect((holder.em!.tables.get('JournalEntryLine') ?? []).filter((line) => line.journalEntryId === body.journalEntryId)).toHaveLength(2)
    expect(mockAfterSuccess).toHaveBeenCalledTimes(1)

    await new Promise((resolve) => setImmediate(resolve))
    expect(mockEmit).toHaveBeenCalledTimes(1)
    const attributes = { journalEntryId: body.journalEntryId, tenantId: TENANT, organizationId: ORG }
    expect(mockLogError).toHaveBeenCalledWith('Failed to enqueue committed journal entry', { err: queueError, ...attributes })
    expect(mockReportError).toHaveBeenCalledWith(queueError, { module: 'ledger', code: 'ledger.posted_event_enqueue_failed', attributes })
  })

  it('reverses only once when the client retries after a failed publication', async () => {
    mockEmit.mockRejectedValueOnce(queueError)
    expect((await reverse()).status).toBe(201)
    await new Promise((resolve) => setImmediate(resolve))

    const retry = await reverse()

    expect(retry.status).toBe(409)
    expect((holder.em!.tables.get('JournalEntry') ?? []).filter((entry) => entry.type === 'REVERSAL')).toHaveLength(1)
  })
})
