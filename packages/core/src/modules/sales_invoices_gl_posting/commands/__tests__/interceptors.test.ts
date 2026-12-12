import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import {
  runCommandInterceptorsBefore,
  runCommandInterceptorsBeforeUndo,
} from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { SalesInvoiceGlPosting } from '../../data/entities'

type Row = Record<string, unknown>
const store = new Map<unknown, Row[]>()
const SalesInvoice = 'sales:sales_invoice'
const lockKeys: string[] = []
const mockLock = jest.fn()
const queryCalls: Array<{ entityId: string; options: QueryOptions }> = []

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/db/advisoryLock')
  return {
    AdvisoryLockUnavailableError: actual.AdvisoryLockUnavailableError,
    withAdvisoryXactLock: (em: unknown, key: string, fn: (txEm: unknown) => Promise<unknown>) => mockLock(em, key, fn),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({ sales: { sales_invoice: 'sales:sales_invoice', sales_invoice_line: 'sales:sales_invoice_line' } }),
}))

const queryEngine = {
  query: async (entityId: string, options: QueryOptions) => {
    queryCalls.push({ entityId, options })
    const id = (options.filters as { id: { $eq: string } }).id.$eq
    const items = (store.get(entityId) ?? [])
      .filter((row) => row.id === id && row.tenantId === options.tenantId && (options.organizationIds ?? []).includes(row.organizationId as string))
      .map((row) => ({
        id: row.id,
        invoice_number: row.invoiceNumber,
        currency_code: row.currencyCode,
        issue_date: row.issueDate,
        order_id: (row.order as { id: string } | undefined)?.id ?? null,
        subtotal_net_amount: row.subtotalNetAmount,
        subtotal_gross_amount: row.subtotalGrossAmount,
        discount_total_amount: row.discountTotalAmount,
        tax_total_amount: row.taxTotalAmount,
        grand_total_net_amount: row.grandTotalNetAmount,
        grand_total_gross_amount: row.grandTotalGrossAmount,
      }))
    return { items, total: items.length, page: 1, pageSize: 1 }
  },
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, entity: unknown, where: Row) =>
    (store.get(entity) ?? []).find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { changedPostedInvoiceFields, interceptors, resolveInvoiceId } from '../interceptors'

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const POSTED = '11111111-1111-4111-8111-111111111111'
const UNPOSTED = '11111111-1111-4111-8111-111111111112'
const ORDER = '77777777-7777-4777-8777-777777777777'

const storedInvoice = {
  id: POSTED,
  tenantId: TENANT,
  organizationId: ORG,
  invoiceNumber: 'FV/1',
  currencyCode: 'PLN',
  issueDate: new Date('2026-11-30T00:00:00.000Z'),
  order: { id: ORDER },
  subtotalNetAmount: '200.0000',
  subtotalGrossAmount: '246.0000',
  discountTotalAmount: '0',
  taxTotalAmount: '46.0000',
  grandTotalNetAmount: '200.0000',
  grandTotalGrossAmount: '246.0000',
}

function context(commandId: string): CommandInterceptorContext {
  return {
    commandId,
    auth: { sub: 'user-without-module-features', tenantId: TENANT, orgId: ORG } as CommandInterceptorContext['auth'],
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => (name === 'queryEngine' ? queryEngine : { name }),
    } as unknown as CommandInterceptorContext['container'],
  }
}

async function update(input: Row) {
  return runCommandInterceptorsBefore(interceptors, 'sales.invoices.update', input, context('sales.invoices.update'), [])
}

beforeEach(() => {
  lockKeys.length = 0
  queryCalls.length = 0
  mockLock.mockReset()
  mockLock.mockImplementation(async (_em: unknown, key: string, fn: (txEm: unknown) => Promise<unknown>) => {
    lockKeys.push(key)
    return fn({ tx: true })
  })
  store.clear()
  store.set(SalesInvoiceGlPosting, [{ salesInvoiceId: POSTED, tenantId: TENANT, organizationId: ORG }])
  store.set(SalesInvoice, [storedInvoice])
})

describe('posted invoice guard', () => {
  it('declares no features and targets every sales invoice command', () => {
    expect(interceptors).toHaveLength(1)
    expect(interceptors[0].features).toBeUndefined()
    expect(interceptors[0].targetCommand).toBe('sales.invoices.*')
  })

  it('checks every write under the invoice posting lock and reads the stored invoice through the query engine', async () => {
    await update({ id: POSTED, invoiceNumber: 'FV/2' })
    expect(lockKeys).toEqual([`sales_invoices_gl_posting:invoice:${POSTED}`])
    expect(queryCalls).toHaveLength(1)
    expect(queryCalls[0]).toMatchObject({
      entityId: SalesInvoice,
      options: { tenantId: TENANT, organizationId: ORG, organizationIds: [ORG], withDeleted: true, filters: { id: { $eq: POSTED } } },
    })
    await update({ id: UNPOSTED, invoiceNumber: 'FV/2' })
    expect(lockKeys).toEqual([`sales_invoices_gl_posting:invoice:${POSTED}`, `sales_invoices_gl_posting:invoice:${UNPOSTED}`])
    expect(queryCalls).toHaveLength(1)
  })

  it('refuses the write with 503 when the posting lock is not free before the deadline, instead of letting it through', async () => {
    mockLock.mockRejectedValueOnce(new AdvisoryLockUnavailableError('deadline', 'key'))
    const result = await update({ id: UNPOSTED, dueDate: '2027-01-15' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({ status: 503, body: expect.objectContaining({ code: 'INVOICE_POSTING_IN_PROGRESS' }) })
  })

  it('does not swallow an unexpected failure of the guard check', async () => {
    mockLock.mockRejectedValueOnce(new Error('connection reset'))
    await expect(update({ id: UNPOSTED, dueDate: '2027-01-15' })).rejects.toThrow('connection reset')
  })

  it('refuses a line replacement and real changes of the posting fields, for a user without module features', async () => {
    const cases: Array<[Row, string]> = [
      [{ replaceLines: true, lines: [] }, 'lines'],
      [{ grandTotalGrossAmount: 300, grandTotalGrossAmountExact: '300' }, 'grandTotalGrossAmount'],
      [{ taxTotalAmountExact: '46.0001' }, 'taxTotalAmount'],
      [{ currencyCode: 'EUR' }, 'currencyCode'],
      [{ issueDate: '2026-12-01T00:00:00.000Z' }, 'issueDate'],
      [{ invoiceNumber: 'FV/2' }, 'invoiceNumber'],
      [{ orderId: null }, 'orderId'],
    ]
    for (const [change, field] of cases) {
      const result = await update({ id: POSTED, ...change })
      expect(result.ok).toBe(false)
      expect(result.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED', fields: [field] }) })
    }
  })

  it('lets through fields the journal entry does not use and unchanged values', async () => {
    const allowed: Row[] = [
      { dueDate: '2027-01-15' },
      { statusEntryId: '88888888-8888-4888-8888-888888888888' },
      { metadata: { note: 'paid by transfer' } },
      { paidTotalAmountExact: '100', outstandingAmountExact: '146' },
      { lines: [{ name: 'ignored on main' }] },
      { grandTotalGrossAmount: 246, grandTotalGrossAmountExact: '246.0000', currencyCode: 'PLN', issueDate: '2026-11-30T00:00:00.000Z', invoiceNumber: 'FV/1', orderId: ORDER },
    ]
    for (const change of allowed) {
      expect((await update({ id: POSTED, ...change })).ok).toBe(true)
    }
  })

  it('refuses deleting a posted invoice and lets unposted invoices change freely', async () => {
    const deleted = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.delete', { id: POSTED }, context('sales.invoices.delete'), [])
    expect(deleted.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED' }) })
    expect((await update({ id: UNPOSTED, replaceLines: true, grandTotalGrossAmountExact: '1' })).ok).toBe(true)
    const created = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.create', { lines: [] }, context('sales.invoices.create'), [])
    expect(created.ok).toBe(true)
  })

  it('refuses the undo of a create on a posted invoice', async () => {
    const result = await runCommandInterceptorsBeforeUndo(
      interceptors,
      'sales.invoices.create',
      { input: {}, logEntry: { resourceId: POSTED }, undoToken: 't' },
      context('sales.invoices.create'),
      [],
    )
    expect(result.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED' }) })
  })

  it('refuses the undo of an update that would restore other posting values, allows one that would not', async () => {
    const undoOf = (before: Row) =>
      runCommandInterceptorsBeforeUndo(
        interceptors,
        'sales.invoices.update',
        { input: { id: POSTED }, logEntry: { resourceId: POSTED, commandPayload: { undo: { before: { invoice: before } } } }, undoToken: 't' },
        context('sales.invoices.update'),
        [],
      )
    const prePosting = await undoOf({ ...storedInvoice, grandTotalGrossAmount: '100.0000', order: undefined, orderId: ORDER })
    expect(prePosting.error).toMatchObject({ status: 409, body: expect.objectContaining({ fields: ['grandTotalGrossAmount'] }) })
    const dueDateOnly = await undoOf({ ...storedInvoice, order: undefined, orderId: ORDER, dueDate: '2027-01-01' })
    expect(dueDateOnly.ok).toBe(true)
  })
})

const idShapes: Array<[string, (id: string) => Row]> = [
  ['{ id }', (id) => ({ id })],
  ['{ recordId }', (id) => ({ recordId: id })],
  ['{ body: { id } }', (id) => ({ body: { id } })],
  ['{ body: {}, query: { id } }', (id) => ({ body: {}, query: { id } })],
]

const expectPosted = (result: { ok: boolean; error?: unknown }) =>
  expect(result.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED' }) })
const expectIdRequired = (result: { ok: boolean; error?: unknown }) =>
  expect(result.error).toMatchObject({ status: 400, body: expect.objectContaining({ code: 'INVOICE_ID_REQUIRED' }) })

describe('posted invoice guard: invoice id shapes', () => {
  it('resolves the id the way requireId does', () => {
    for (const [, shape] of idShapes) expect(resolveInvoiceId(shape(POSTED))).toBe(POSTED)
    expect(resolveInvoiceId(undefined, { query: { id: POSTED } })).toBe(POSTED)
    expect(resolveInvoiceId(POSTED)).toBe(POSTED)
    expect(resolveInvoiceId({}, { body: {} }, null)).toBeNull()
  })

  it.each(idShapes)('update with %s refuses a posting-field change on a posted invoice', async (_label, shape) => {
    expectPosted(await update({ ...shape(POSTED), invoiceNumber: 'FV/2' }))
  })

  it('update without an invoice id is refused with 400 INVOICE_ID_REQUIRED', async () => {
    expectIdRequired(await update({ invoiceNumber: 'FV/2' }))
    expectIdRequired(await update({ body: {}, query: {} }))
  })

  it.each(idShapes)('delete with %s refuses a posted invoice', async (_label, shape) => {
    const result = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.delete', shape(POSTED), context('sales.invoices.delete'), [])
    expectPosted(result)
  })

  it.each(idShapes)('delete with %s lets an unposted invoice go', async (_label, shape) => {
    const result = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.delete', shape(UNPOSTED), context('sales.invoices.delete'), [])
    expect(result.ok).toBe(true)
  })

  it('delete without an invoice id is refused with 400 INVOICE_ID_REQUIRED', async () => {
    const result = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.delete', { body: {}, query: {} }, context('sales.invoices.delete'), [])
    expectIdRequired(result)
  })

  it.each(idShapes)('undo of a create or delete with the id only in the input as %s refuses a posted invoice', async (_label, shape) => {
    for (const commandId of ['sales.invoices.create', 'sales.invoices.delete']) {
      const result = await runCommandInterceptorsBeforeUndo(
        interceptors,
        commandId,
        { input: shape(POSTED), logEntry: {}, undoToken: 't' },
        context(commandId),
        [],
      )
      expectPosted(result)
    }
  })

  it.each(idShapes)('undo of an update with the id only in the input as %s refuses restoring other posting values', async (_label, shape) => {
    const result = await runCommandInterceptorsBeforeUndo(
      interceptors,
      'sales.invoices.update',
      { input: shape(POSTED), logEntry: { commandPayload: { undo: { before: { invoice: { ...storedInvoice, order: undefined, orderId: ORDER, invoiceNumber: 'FV/0' } } } } }, undoToken: 't' },
      context('sales.invoices.update'),
      [],
    )
    expect(result.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED', fields: ['invoiceNumber'] }) })
  })

  it('undo without any invoice id is refused with 400 INVOICE_ID_REQUIRED', async () => {
    for (const commandId of ['sales.invoices.create', 'sales.invoices.update', 'sales.invoices.delete']) {
      const result = await runCommandInterceptorsBeforeUndo(
        interceptors,
        commandId,
        { input: {}, logEntry: {}, undoToken: 't' },
        context(commandId),
        [],
      )
      expectIdRequired(result)
    }
  })

  it('a create needs no invoice id', async () => {
    const result = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.create', { lines: [] }, context('sales.invoices.create'), [])
    expect(result.ok).toBe(true)
  })
})

describe('changedPostedInvoiceFields', () => {
  const snapshot = {
    invoiceNumber: 'FV/1',
    currencyCode: 'PLN',
    issueDate: '2026-11-30T00:00:00.000Z',
    orderId: ORDER,
    subtotalNetAmount: '200.0000',
    subtotalGrossAmount: '246.0000',
    discountTotalAmount: '0',
    taxTotalAmount: '46.0000',
    grandTotalNetAmount: '200.0000',
    grandTotalGrossAmount: '246.0000',
  }

  it('compares amounts as exact decimals and prefers the exact field', () => {
    expect(changedPostedInvoiceFields({ grandTotalGrossAmountExact: '246', grandTotalGrossAmount: 246 }, snapshot)).toEqual([])
    expect(changedPostedInvoiceFields({ grandTotalGrossAmountExact: '246.00001' }, snapshot)).toEqual(['grandTotalGrossAmount'])
  })

  it('compares the order and the issue date with the stored values', () => {
    expect(changedPostedInvoiceFields({ orderId: ORDER, issueDate: new Date('2026-11-30T00:00:00.000Z') }, snapshot)).toEqual([])
    expect(changedPostedInvoiceFields({ orderId: null }, { ...snapshot, orderId: null })).toEqual([])
    expect(changedPostedInvoiceFields({ orderId: ORDER }, { ...snapshot, orderId: null })).toEqual(['orderId'])
    expect(changedPostedInvoiceFields({ issueDate: null }, { ...snapshot, issueDate: null })).toEqual([])
  })
})
