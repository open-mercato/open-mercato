import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesCreditMemo, SalesInvoice, SalesOrder } from '../../data/entities'
import {
  buildBillingListFilters,
  enrichCreditMemoListResponse,
  enrichInvoiceListResponse,
  resolveBillingReadScope,
} from '../billingDocuments'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const findMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORDER = '33333333-3333-4333-8333-333333333333'
const INVOICE = '44444444-4444-4444-8444-444444444444'
const OTHER_INVOICE = '55555555-5555-4555-8555-555555555555'

function buildCtx(): CrudCtx {
  return {
    container: { resolve: () => ({}) },
    auth: { tenantId: TENANT, orgId: ORG, sub: 'user' },
    selectedOrganizationId: ORG,
    organizationIds: null,
    organizationScope: null,
  } as unknown as CrudCtx
}

function respondByEntity(rows: Map<unknown, unknown[]>) {
  findMock.mockImplementation(async (_em, entity) => (rows.get(entity) ?? []) as never)
}

beforeEach(() => {
  findMock.mockReset()
})

describe('resolveBillingReadScope', () => {
  it('scopes to the selected organization', () => {
    expect(resolveBillingReadScope(buildCtx())).toEqual({ tenantId: TENANT, organizationId: ORG })
  })

  it('returns no scope without a tenant', () => {
    expect(resolveBillingReadScope({ ...buildCtx(), auth: null } as unknown as CrudCtx)).toBeNull()
  })
})

describe('buildBillingListFilters', () => {
  it('filters by status and an inclusive issue-date range', async () => {
    const filters = await buildBillingListFilters(
      { status: 'paid', issueDateFrom: '2026-12-01', issueDateTo: '2026-12-31' },
      buildCtx(),
      ['invoice_number'],
    )
    expect(filters.status).toEqual({ $eq: 'paid' })
    expect(filters.issue_date).toEqual({
      $gte: new Date('2026-12-01T00:00:00.000Z'),
      $lte: new Date('2026-12-31T23:59:59.999Z'),
    })
    expect(findMock).not.toHaveBeenCalled()
  })

  it('matches the search term against the document fields and the order number', async () => {
    respondByEntity(new Map([[SalesOrder, [{ id: ORDER }]]]))
    const filters = await buildBillingListFilters({ search: ' SO-10_% ' }, buildCtx(), ['invoice_number', 'status'])
    expect(filters.$or).toEqual([
      { invoice_number: { $ilike: '%SO-10\\_\\%%' } },
      { status: { $ilike: '%SO-10\\_\\%%' } },
      { order_id: { $in: [ORDER] } },
    ])
    const [, entity, where] = findMock.mock.calls[0]
    expect(entity).toBe(SalesOrder)
    expect(where).toMatchObject({ tenantId: TENANT, organizationId: ORG, deletedAt: null })
  })

  it('leaves out the order clause when no order number matches', async () => {
    respondByEntity(new Map())
    const filters = await buildBillingListFilters({ search: 'INV' }, buildCtx(), ['invoice_number'])
    expect(filters.$or).toEqual([{ invoice_number: { $ilike: '%INV%' } }])
  })
})

describe('enrichInvoiceListResponse', () => {
  it('adds the order number, customer name and credited amount', async () => {
    respondByEntity(new Map<unknown, unknown[]>([
      [SalesOrder, [{ id: ORDER, orderNumber: 'SO-1', customerSnapshot: { customer: { displayName: 'Acme' } } }]],
      [SalesCreditMemo, [
        { id: 'cm-1', invoice: INVOICE, grandTotalGrossAmount: '10.50' },
        { id: 'cm-2', invoice: { id: INVOICE }, grandTotalGrossAmount: '4.25' },
      ]],
    ]))
    const payload = {
      items: [
        { id: INVOICE, order_id: ORDER, currency_code: 'EUR' },
        { id: OTHER_INVOICE, order_id: null, currency_code: 'USD' },
      ],
    }
    await enrichInvoiceListResponse(payload, buildCtx())
    expect(payload.items[0]).toMatchObject({
      order_number: 'SO-1',
      customer_name: 'Acme',
      credited: { amount: '14.75', currencyCode: 'EUR' },
    })
    expect(payload.items[1]).toMatchObject({
      order_number: null,
      customer_name: null,
      credited: { amount: '0', currencyCode: 'USD' },
    })
    const creditMemoCall = findMock.mock.calls.find(([, entity]) => entity === SalesCreditMemo)
    expect(creditMemoCall?.[2]).toMatchObject({ tenantId: TENANT, organizationId: ORG, deletedAt: null })
  })

  it('does nothing for an empty page', async () => {
    const payload = { items: [] }
    await enrichInvoiceListResponse(payload, buildCtx())
    expect(findMock).not.toHaveBeenCalled()
  })
})

describe('enrichCreditMemoListResponse', () => {
  it('adds the order number, customer name and invoice number', async () => {
    respondByEntity(new Map<unknown, unknown[]>([
      [SalesOrder, [{ id: ORDER, orderNumber: 'SO-1', customerSnapshot: null }]],
      [SalesInvoice, [{ id: INVOICE, invoiceNumber: 'INV-7' }]],
    ]))
    const payload = { items: [{ id: 'cm-1', order_id: ORDER, invoice_id: INVOICE }] }
    await enrichCreditMemoListResponse(payload, buildCtx())
    expect(payload.items[0]).toMatchObject({ order_number: 'SO-1', customer_name: null, invoice_number: 'INV-7' })
  })
})
