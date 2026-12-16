import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { LedgerAccount } from '@open-mercato/core/modules/ledger/data/entities'
import { SalesInvoiceGlPosting, SalesInvoiceLineRevenueAccount } from '../../data/entities'

type Row = Record<string, unknown>

const store = new Map<unknown, Row[]>()
const calls: string[] = []
const mockLock = jest.fn()
const mockLedgerExecute = jest.fn()
const mockEmit = jest.fn()
const mockSettings = jest.fn()
const mockAssertConfigsEnabled = jest.fn()
const findOneOptions: Array<{ entity: unknown; options: unknown }> = []
const SalesInvoice = 'sales:sales_invoice'
const SalesInvoiceLine = 'sales:sales_invoice_line'
const SALES_ENTITY_IDS = { sales: { sales_invoice: SalesInvoice, sales_invoice_line: SalesInvoiceLine } }
const mockEntityIds = jest.fn()
const queryCalls: Array<{ entityId: string; options: QueryOptions }> = []

type IdFilter = { $eq?: string; $in?: string[] }

function inScope(row: Row, options: QueryOptions): boolean {
  if (row.tenantId !== options.tenantId) return false
  if (!(options.organizationIds ?? []).includes(row.organizationId as string)) return false
  return options.withDeleted === true || !row.deletedAt
}

function matchesId(value: unknown, filter: IdFilter | undefined): boolean {
  if (!filter) return true
  if (filter.$eq !== undefined) return value === filter.$eq
  if (filter.$in !== undefined) return filter.$in.includes(value as string)
  return true
}

const queryEngine = {
  query: jest.fn(async (entityId: string, options: QueryOptions) => {
    queryCalls.push({ entityId, options })
    const filters = (options.filters ?? {}) as Record<string, IdFilter>
    const rows = (store.get(entityId) ?? []).filter((row) => inScope(row, options))
    if (entityId === SalesInvoice) {
      const items = rows
        .filter((row) => matchesId(row.id, filters.id))
        .map((row) => ({
          id: row.id,
          invoice_number: row.invoiceNumber,
          status: null,
          issue_date: row.issueDate,
          due_date: null,
          currency_code: row.currencyCode,
          grand_total_net_amount: row.grandTotalNetAmount,
          tax_total_amount: row.taxTotalAmount,
          grand_total_gross_amount: row.grandTotalGrossAmount,
        }))
      return { items, total: items.length, page: 1, pageSize: items.length }
    }
    const items = rows
      .filter((row) => matchesId(row.invoice, filters.invoice_id))
      .sort((left, right) => Number(left.lineNumber) - Number(right.lineNumber))
      .map((row) => ({
        id: row.id,
        invoice_id: row.invoice,
        line_number: row.lineNumber,
        kind: row.kind,
        name: null,
        description: null,
        quantity: '1',
        quantity_unit: null,
        total_net_amount: row.totalNetAmount,
        tax_amount: row.taxAmount,
        total_gross_amount: null,
      }))
    return { items, total: items.length, page: 1, pageSize: items.length }
  }),
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key]
    if (expected && typeof expected === 'object' && '$in' in (expected as Row)) {
      return ((expected as { $in: unknown[] }).$in).includes(actual)
    }
    if (expected === null) return actual === null || actual === undefined
    return actual === expected
  })
}

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, key: string, fn: (txEm: unknown) => Promise<unknown>) => mockLock(em, key, fn),
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: (...args: unknown[]) => mockEntityIds(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async (_em: unknown, entity: unknown, where: Row) =>
    (store.get(entity) ?? []).filter((row) => matches(row, where)),
  findOneWithDecryption: async (_em: unknown, entity: unknown, where: Row, options: unknown) => {
    findOneOptions.push({ entity, options })
    return (store.get(entity) ?? []).find((row) => matches(row, where)) ?? null
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string, params?: Record<string, string>) =>
      params ? fallback.replace(/\{(\w+)\}/g, (_match, name: string) => params[name] ?? '') : fallback,
  }),
}))

jest.mock('@open-mercato/core/modules/ledger/events', () => ({
  emitLedgerEvent: (...args: unknown[]) => {
    calls.push('emit')
    return mockEmit(...args)
  },
}))

jest.mock('../../lib/moduleConfig', () => ({
  readSettingsSnapshot: (...args: unknown[]) => mockSettings(...args),
  assertConfigsEnabled: (...args: unknown[]) => mockAssertConfigsEnabled(...args),
}))

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const INVOICE = '11111111-1111-4111-8111-111111111111'
const LINE_1 = '22222222-2222-4222-8222-222222222221'
const LINE_2 = '22222222-2222-4222-8222-222222222222'
const RECEIVABLE = '33333333-3333-4333-8333-333333333331'
const VAT = '33333333-3333-4333-8333-333333333332'
const REVENUE = '33333333-3333-4333-8333-333333333333'
const FOREIGN_ACCOUNT = '33333333-3333-4333-8333-333333333334'
const PLN = '44444444-4444-4444-8444-444444444441'
const EUR = '44444444-4444-4444-8444-444444444442'
const ENTRY = '55555555-5555-4555-8555-555555555555'
const ISSUE_DATE = new Date('2026-11-30T00:00:00.000Z')

const created: Array<{ entity: unknown; data: Row }> = []
let flushError: unknown = null
const em = {
  create: jest.fn((entity: unknown, data: Row) => {
    created.push({ entity, data })
    return { ...data }
  }),
  flush: jest.fn(async () => {
    calls.push('flush')
    if (flushError) throw flushError
  }),
}

function ctx(overrides: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'queryEngine') return queryEngine
        if (name === 'commandBus') return { execute: mockLedgerExecute }
        throw new Error(`[internal] unexpected ${name}`)
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: null,
    ...overrides,
  }
}

const input = {
  salesInvoiceId: INVOICE,
  lineAccounts: [
    { salesInvoiceLineId: LINE_1, accountId: REVENUE },
    { salesInvoiceLineId: LINE_2, accountId: REVENUE },
  ],
}

function seed() {
  store.clear()
  store.set(SalesInvoice, [
    {
      id: INVOICE,
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      invoiceNumber: 'FV/2026/11/0001',
      issueDate: ISSUE_DATE,
      currencyCode: 'PLN',
      grandTotalGrossAmount: '246.0000',
    },
  ])
  store.set(SalesInvoiceLine, [
    { id: LINE_1, invoice: INVOICE, lineNumber: 1, tenantId: TENANT, organizationId: ORG, kind: 'product', totalNetAmount: '100.0000', taxAmount: '23.0000' },
    { id: LINE_2, invoice: INVOICE, lineNumber: 2, tenantId: TENANT, organizationId: ORG, kind: 'service', totalNetAmount: '100.0000', taxAmount: '23.0000' },
  ])
  store.set(LedgerAccount, [RECEIVABLE, VAT, REVENUE].map((id) => ({ id, tenantId: TENANT, organizationId: ORG, deletedAt: null })).concat([
    { id: FOREIGN_ACCOUNT, tenantId: TENANT, organizationId: OTHER_ORG, deletedAt: null },
  ]))
  store.set(Currency, [
    { id: PLN, code: 'PLN', isBase: true, tenantId: TENANT, organizationId: ORG, deletedAt: null },
    { id: EUR, code: 'EUR', isBase: false, tenantId: TENANT, organizationId: ORG, deletedAt: null },
  ])
  store.set(SalesInvoiceGlPosting, [])
}

async function run(overrides: Partial<CommandRuntimeContext> = {}, payload: unknown = input) {
  const { default: command } = await import('../postSalesInvoiceToLedger')
  return command.execute(payload as never, ctx(overrides))
}

async function expectRejection(code: string, status = 422, payload: unknown = input) {
  await expect(run({}, payload)).rejects.toMatchObject({ status, body: expect.objectContaining({ code }) })
  expect(mockLedgerExecute).not.toHaveBeenCalled()
  expect(created).toHaveLength(0)
  expect(mockEmit).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  calls.length = 0
  created.length = 0
  findOneOptions.length = 0
  queryCalls.length = 0
  flushError = null
  mockEntityIds.mockReturnValue(SALES_ENTITY_IDS)
  seed()
  mockLock.mockImplementation(async (lockEm: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => {
    const result = await fn(lockEm)
    calls.push('commit')
    return result
  })
  mockSettings.mockResolvedValue({
    receivableAccountId: RECEIVABLE,
    vatOutputAccountId: VAT,
    roundingAccountId: null,
    postingEnabled: true,
    updatedAt: new Date(),
  })
  mockLedgerExecute.mockImplementation(async (_id: string, options: { input: { lines: Array<Row> } }) => ({
    result: {
      journalEntryId: ENTRY,
      sequenceNumber: 7,
      lines: options.input.lines.map((line, index) => ({
        id: `line-${index}`,
        accountId: line.accountId,
        debit: line.debit ?? '0',
        credit: line.credit ?? '0',
        currencyId: PLN,
        exchangeRate: '1',
        amountCurrency: line.debit ?? line.credit,
      })),
    },
    logEntry: null,
  }))
  mockEmit.mockResolvedValue(undefined)
})

describe('postSalesInvoiceToLedger', () => {
  it('posts the invoice through the ledger in one transaction and publishes the event after the commit', async () => {
    const result = await run()

    expect(mockLock).toHaveBeenCalledWith(em, `sales_invoices_gl_posting:invoice:${INVOICE}`, expect.any(Function))
    const [commandId, options] = mockLedgerExecute.mock.calls[0]
    expect(commandId).toBe('ledger.postJournalEntry')
    expect(options.ctx.transactionalEm).toBe(em)
    expect(options.input).toEqual({
      organizationId: ORG,
      tenantId: TENANT,
      operationDate: ISSUE_DATE,
      documentType: 'external_own',
      documentNumber: 'FV/2026/11/0001',
      documentDate: ISSUE_DATE,
      description: 'Sales invoice FV/2026/11/0001',
      type: 'NORMAL',
      currencyId: PLN,
      referenceType: 'sales:sales_invoice',
      referenceId: INVOICE,
      lines: [
        { accountId: RECEIVABLE, debit: '246' },
        { accountId: REVENUE, credit: '100' },
        { accountId: REVENUE, credit: '100' },
        { accountId: VAT, credit: '46' },
      ],
    })

    expect(created.filter((row) => row.entity === SalesInvoiceGlPosting).map((row) => row.data)).toEqual([
      expect.objectContaining({ salesInvoiceId: INVOICE, journalEntryId: ENTRY, contractorId: null, tenantId: TENANT, organizationId: ORG }),
    ])
    expect(created.filter((row) => row.entity === SalesInvoiceLineRevenueAccount).map((row) => [row.data.salesInvoiceLineId, row.data.accountId]))
      .toEqual([[LINE_1, REVENUE], [LINE_2, REVENUE]])

    expect(calls).toEqual(['flush', 'commit', 'emit'])
    const [eventId, payload, eventOptions] = mockEmit.mock.calls[0]
    expect(eventId).toBe('ledger.journal_entry.posted')
    expect(eventOptions).toEqual({ persistent: true })
    expect(payload).toMatchObject({
      journalEntryId: ENTRY,
      sequenceNumber: 7,
      type: 'NORMAL',
      operationDate: '2026-11-30',
      organizationId: ORG,
      tenantId: TENANT,
      referenceType: 'sales:sales_invoice',
      referenceId: INVOICE,
    })
    expect(payload.lines).toHaveLength(4)

    expect(result).toMatchObject({ salesInvoiceId: INVOICE, journalEntryId: ENTRY, sequenceNumber: 7, contractorId: null, operationDate: '2026-11-30' })
    expect(queryCalls.map((call) => call.entityId)).toEqual([SalesInvoice, SalesInvoiceLine])
    for (const call of queryCalls) {
      expect(call.options).toMatchObject({ tenantId: TENANT, organizationId: ORG, organizationIds: [ORG] })
      expect(call.options.withDeleted).toBeUndefined()
    }
    expect(queryCalls[0].options.filters).toEqual({ id: { $eq: INVOICE } })
    expect(queryCalls[1].options.filters).toEqual({ invoice_id: { $in: [INVOICE] } })
  })

  it('reads the invoice under the posting lock, inside the locked callback', async () => {
    mockLock.mockImplementationOnce(async (lockEm: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => {
      calls.push('lock')
      expect(queryCalls).toHaveLength(0)
      const result = await fn(lockEm)
      calls.push('commit')
      return result
    })
    await run()
    expect(calls).toEqual(['lock', 'flush', 'commit', 'emit'])
    expect(queryCalls).toHaveLength(2)
  })

  it('answers 503 SALES_MODULE_UNAVAILABLE when the sales entities are not registered, before any write', async () => {
    mockEntityIds.mockReturnValue({})
    await expectRejection('SALES_MODULE_UNAVAILABLE', 503)
  })

  it('refuses a composed call inside a caller transaction before the lock, any read or the event', async () => {
    await expect(run({ transactionalEm: {} as never })).rejects.toThrow('[internal]')
    expect(mockLock).not.toHaveBeenCalled()
    expect(mockSettings).not.toHaveBeenCalled()
    expect(mockLedgerExecute).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('answers 503 SETTINGS_STORAGE_UNAVAILABLE when the configs module is disabled, before the lock and any read', async () => {
    mockAssertConfigsEnabled.mockImplementationOnce(() => {
      throw new CrudHttpError(503, { error: 'disabled', code: 'SETTINGS_STORAGE_UNAVAILABLE' })
    })
    await expectRejection('SETTINGS_STORAGE_UNAVAILABLE', 503)
    expect(mockLock).not.toHaveBeenCalled()
    expect(mockSettings).not.toHaveBeenCalled()
  })

  it('refuses when posting is disabled or the accounts are not configured', async () => {
    mockSettings.mockResolvedValueOnce({ receivableAccountId: RECEIVABLE, vatOutputAccountId: VAT, roundingAccountId: null, postingEnabled: false, updatedAt: null })
    await expectRejection('POSTING_DISABLED')
    mockSettings.mockResolvedValueOnce({ receivableAccountId: null, vatOutputAccountId: VAT, roundingAccountId: null, postingEnabled: true, updatedAt: null })
    await expectRejection('ACCOUNTS_NOT_CONFIGURED')
  })

  it('refuses an invoice that is already posted, before reading it', async () => {
    store.set(SalesInvoiceGlPosting, [{ salesInvoiceId: INVOICE, tenantId: TENANT, organizationId: ORG }])
    await expectRejection('ALREADY_POSTED', 409)
    expect(queryCalls).toHaveLength(0)
  })

  it('answers 404 for an invoice of another organization or a deleted one', async () => {
    store.set(SalesInvoice, [{ ...store.get(SalesInvoice)![0], organizationId: OTHER_ORG }])
    await expectRejection('INVOICE_NOT_FOUND', 404)
    store.set(SalesInvoice, [{ ...store.get(SalesInvoice)![0], organizationId: ORG, deletedAt: new Date() }])
    await expectRejection('INVOICE_NOT_FOUND', 404)
  })

  it('validates the invoice in the documented order', async () => {
    const invoice = store.get(SalesInvoice)![0]
    store.set(SalesInvoice, [{ ...invoice, issueDate: null, grandTotalGrossAmount: '1' }])
    await expectRejection('ISSUE_DATE_MISSING')
    store.set(SalesInvoice, [{ ...invoice, grandTotalGrossAmount: '246.0001' }])
    await expectRejection('INVOICE_TOTALS_MISMATCH')
    store.set(SalesInvoice, [invoice])
    const lines = store.get(SalesInvoiceLine)!
    store.set(SalesInvoiceLine, [{ ...lines[0], kind: 'discount' }, lines[1]])
    await expectRejection('UNSUPPORTED_LINE_KIND')
  })

  it('requires an explicit operation date when the issue date is not midnight UTC, before any write', async () => {
    store.set(SalesInvoice, [{ ...store.get(SalesInvoice)![0], issueDate: new Date('2026-11-30T00:00:00+01:00') }])
    await expectRejection('OPERATION_DATE_REQUIRED')
  })

  it('posts on an explicit operation date, used as the document date too', async () => {
    store.set(SalesInvoice, [{ ...store.get(SalesInvoice)![0], issueDate: new Date('2026-11-30T00:00:00+01:00') }])
    const result = await run({}, { ...input, operationDate: '2026-11-30' })
    const [, options] = mockLedgerExecute.mock.calls[0]
    expect(options.input.operationDate).toEqual(new Date('2026-11-30T00:00:00.000Z'))
    expect(options.input.documentDate).toEqual(new Date('2026-11-30T00:00:00.000Z'))
    expect(mockEmit.mock.calls[0][1]).toMatchObject({ operationDate: '2026-11-30' })
    expect(result).toMatchObject({ operationDate: '2026-11-30' })
  })

  it('refuses an operation date that is not a calendar day as invalid input', async () => {
    await expect(run({}, { ...input, operationDate: '2026-02-30' })).rejects.toMatchObject({ name: 'ZodError' })
    expect(mockLedgerExecute).not.toHaveBeenCalled()
  })

  it('requires exactly one account per invoice line', async () => {
    await expectRejection('INVALID_LINE_ACCOUNTS', 422, { ...input, lineAccounts: [input.lineAccounts[0]] })
    await expectRejection('INVALID_LINE_ACCOUNTS', 422, { ...input, lineAccounts: [input.lineAccounts[0], input.lineAccounts[0]] })
    await expectRejection('INVALID_LINE_ACCOUNTS', 422, {
      ...input,
      lineAccounts: [...input.lineAccounts, { salesInvoiceLineId: '99999999-9999-4999-8999-999999999999', accountId: REVENUE }],
    })
  })

  it('refuses an account outside the organization', async () => {
    await expectRejection('ACCOUNT_OUT_OF_SCOPE', 422, {
      ...input,
      lineAccounts: [input.lineAccounts[0], { salesInvoiceLineId: LINE_2, accountId: FOREIGN_ACCOUNT }],
    })
  })

  it('posts base-currency invoices only', async () => {
    const invoice = store.get(SalesInvoice)![0]
    store.set(SalesInvoice, [{ ...invoice, currencyCode: 'USD' }])
    await expectRejection('CURRENCY_UNRESOLVED')
    store.set(SalesInvoice, [{ ...invoice, currencyCode: 'EUR' }])
    await expectRejection('EXCHANGE_RATE_MISSING')
    store.set(SalesInvoice, [invoice])
    store.set(Currency, store.get(Currency)!.map((currency) => ({ ...currency, isBase: false })))
    await expectRejection('BASE_CURRENCY_UNRESOLVED')
  })

  it('refuses amounts beyond four decimal places instead of rounding them', async () => {
    const lines = store.get(SalesInvoiceLine)!
    store.set(SalesInvoiceLine, [{ ...lines[0], totalNetAmount: '100.00001' }, lines[1]])
    store.set(SalesInvoice, [{ ...store.get(SalesInvoice)![0], grandTotalGrossAmount: '246.00001' }])
    await expectRejection('UNPOSTABLE_INVOICE_AMOUNTS')
  })

  it('refuses an explicit contractor while no contractor registry exists', async () => {
    await expectRejection('CONTRACTOR_OUT_OF_SCOPE', 422, { ...input, contractorId: '66666666-6666-4666-8666-666666666666' })
  })

  it('passes a ledger rejection through unchanged and publishes nothing', async () => {
    const ledgerError = new CrudHttpError(422, { error: 'The fiscal period covering this operation date is locked.' })
    mockLedgerExecute.mockRejectedValueOnce(ledgerError)
    await expect(run()).rejects.toBe(ledgerError)
    expect(created).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('maps a unique violation of the posting index to 409 ALREADY_POSTED', async () => {
    flushError = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'sales_invoice_gl_postings_scope_invoice_unique' })
    await expect(run()).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'ALREADY_POSTED' }) })
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('requires an organization', async () => {
    await expect(run({ selectedOrganizationId: null, auth: { sub: 'user-1', tenantId: TENANT, orgId: null } as CommandRuntimeContext['auth'] }))
      .rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'ORGANIZATION_REQUIRED' }) })
  })

  it('keeps the post-commit event failure from failing the committed posting', async () => {
    mockEmit.mockRejectedValueOnce(new Error('queue down'))
    await expect(run()).resolves.toMatchObject({ journalEntryId: ENTRY })
  })
})
