const mockEntityIds = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: (...args: unknown[]) => mockEntityIds(...args),
}))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { QueryEngine, QueryOptions } from '@open-mercato/shared/lib/query/types'
import {
  findInvoice,
  groupLinesByInvoice,
  listInvoiceLines,
  listInvoicePage,
  resolveSalesEntityIds,
} from '../invoiceReadModel'

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const IDS = { invoice: 'sales:sales_invoice', line: 'sales:sales_invoice_line' } as const
const translate = (_key: string, fallback: string) => fallback

const invoiceRow = {
  id: 'inv-1',
  invoice_number: 'FS/2026/001',
  status: 'issued',
  issue_date: new Date('2026-11-15T00:00:00.000Z'),
  due_date: '2026-11-29T00:00:00.000Z',
  currency_code: 'PLN',
  grand_total_net_amount: '200.0000',
  tax_total_amount: '46.0000',
  grand_total_gross_amount: '246.0000',
}

function lineRow(index: number, invoiceId = 'inv-1') {
  return {
    id: `line-${index}`,
    invoice_id: invoiceId,
    line_number: index,
    kind: 'product',
    name: `Line ${index}`,
    description: null,
    quantity: '1.0000',
    quantity_unit: null,
    total_net_amount: '100.0000',
    tax_amount: '23.0000',
    total_gross_amount: '123.0000',
  }
}

function engine(pages: unknown[][], total = 0) {
  const query = jest.fn(async (_entity: string, opts?: QueryOptions) => {
    const page = opts?.page?.page ?? 1
    return { items: pages[page - 1] ?? [], page, pageSize: opts?.page?.pageSize ?? 50, total }
  })
  return { engine: { query } as unknown as QueryEngine, query }
}

beforeEach(() => {
  mockEntityIds.mockReset()
})

describe('resolveSalesEntityIds', () => {
  it('reads the sales entity ids at runtime', () => {
    mockEntityIds.mockReturnValue({ sales: { sales_invoice: IDS.invoice, sales_invoice_line: IDS.line } })
    expect(resolveSalesEntityIds(translate)).toEqual(IDS)
    expect(mockEntityIds).toHaveBeenCalledWith(false)
  })

  it('answers 503 SALES_MODULE_UNAVAILABLE when the sales module is not registered', () => {
    mockEntityIds.mockReturnValue({ ledger: {} })
    try {
      resolveSalesEntityIds(translate)
      throw new Error('[internal] expected a rejection')
    } catch (err) {
      expect(isCrudHttpError(err)).toBe(true)
      expect(err).toMatchObject({ status: 503, body: { code: 'SALES_MODULE_UNAVAILABLE' } })
    }
  })
})

describe('listInvoicePage', () => {
  it('queries exactly the selected organization and orders by issue date, then id', async () => {
    const { engine: qe, query } = engine([[], [invoiceRow]], 1)
    const page = await listInvoicePage(qe, IDS, SCOPE, { page: 2, pageSize: 25, sortDir: 'asc' })
    expect(page.total).toBe(1)
    expect(page.items[0]).toEqual({
      id: 'inv-1',
      invoiceNumber: 'FS/2026/001',
      status: 'issued',
      issueDate: '2026-11-15T00:00:00.000Z',
      dueDate: '2026-11-29T00:00:00.000Z',
      currencyCode: 'PLN',
      grandTotalNetAmount: '200.0000',
      taxTotalAmount: '46.0000',
      grandTotalGrossAmount: '246.0000',
    })
    const [entity, opts] = query.mock.calls[0]
    expect(entity).toBe(IDS.invoice)
    expect(opts).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      organizationIds: ['org-1'],
      page: { page: 2, pageSize: 25 },
      sort: [
        { field: 'issue_date', dir: 'asc' },
        { field: 'id', dir: 'asc' },
      ],
      filters: {},
    })
  })

  it('narrows by posted ids and skips the query for an empty id set', async () => {
    const { engine: qe, query } = engine([[invoiceRow]], 1)
    await listInvoicePage(qe, IDS, SCOPE, { page: 1, pageSize: 50, sortDir: 'desc', ids: { notIn: ['inv-9'] } })
    expect(query.mock.calls[0][1]?.filters).toEqual({ id: { $nin: ['inv-9'] } })
    await expect(
      listInvoicePage(qe, IDS, SCOPE, { page: 1, pageSize: 50, sortDir: 'desc', ids: { in: [] } }),
    ).resolves.toEqual({ items: [], total: 0 })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('rejects a row without the gross total instead of guessing it', async () => {
    const { engine: qe } = engine([[{ ...invoiceRow, grand_total_gross_amount: undefined }]], 1)
    await expect(listInvoicePage(qe, IDS, SCOPE, { page: 1, pageSize: 50, sortDir: 'desc' })).rejects.toThrow()
  })
})

describe('findInvoice', () => {
  it('returns null when the organization has no such invoice', async () => {
    const { engine: qe, query } = engine([[]], 0)
    await expect(findInvoice(qe, IDS, SCOPE, 'inv-x')).resolves.toBeNull()
    expect(query.mock.calls[0][1]).toMatchObject({ organizationIds: ['org-1'], filters: { id: { $eq: 'inv-x' } } })
  })
})

describe('listInvoiceLines', () => {
  it('reads every page of lines of the given invoices', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => lineRow(index + 1))
    const { engine: qe, query } = engine([firstPage, [lineRow(101)]])
    const lines = await listInvoiceLines(qe, IDS, SCOPE, ['inv-1'])
    expect(lines).toHaveLength(101)
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[0][0]).toBe(IDS.line)
    expect(query.mock.calls[0][1]).toMatchObject({ organizationIds: ['org-1'], filters: { invoice_id: { $in: ['inv-1'] } } })
    expect(lines[0]).toMatchObject({ id: 'line-1', invoiceId: 'inv-1', lineNumber: 1, totalNetAmount: '100.0000', taxAmount: '23.0000' })
  })

  it('does not query without invoices', async () => {
    const { engine: qe, query } = engine([])
    await expect(listInvoiceLines(qe, IDS, SCOPE, [])).resolves.toEqual([])
    expect(query).not.toHaveBeenCalled()
  })

  it('groups lines by invoice', async () => {
    const { engine: qe } = engine([[lineRow(1, 'inv-1'), lineRow(2, 'inv-2'), lineRow(3, 'inv-1')]])
    const grouped = groupLinesByInvoice(await listInvoiceLines(qe, IDS, SCOPE, ['inv-1', 'inv-2']))
    expect(grouped.get('inv-1')?.map((line) => line.id)).toEqual(['line-1', 'line-3'])
    expect(grouped.get('inv-2')?.map((line) => line.id)).toEqual(['line-2'])
  })
})
