import { billingDocumentHref, buildBillingListQuery, mapBillingDocumentRow } from '../billingDocumentRows'

const INVOICE_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'

describe('billingDocumentHref', () => {
  it('links invoices and credit memos to their own pages', () => {
    expect(billingDocumentHref('invoice', INVOICE_ID)).toBe(`/backend/sales/invoices/${INVOICE_ID}`)
    expect(billingDocumentHref('credit_memo', 'cm-1')).toBe('/backend/sales/credit-memos/cm-1')
  })
})

describe('mapBillingDocumentRow', () => {
  it('maps an invoice list item', () => {
    const row = mapBillingDocumentRow('invoice', {
      id: INVOICE_ID,
      invoice_number: 'INV-1',
      order_id: ORDER_ID,
      order_number: 'SO-1',
      customer_name: 'Acme',
      status: 'issued',
      issue_date: '2026-12-01T00:00:00.000Z',
      currency_code: 'EUR',
      grand_total_gross_amount: '123.00',
      outstanding_amount: '23.00',
      credited: { amount: '100.00', currencyCode: 'EUR' },
    })
    expect(row).toMatchObject({
      id: INVOICE_ID,
      kind: 'invoice',
      number: 'INV-1',
      orderId: ORDER_ID,
      orderNumber: 'SO-1',
      customerName: 'Acme',
      status: 'issued',
      currencyCode: 'EUR',
      total: '123.00',
      outstanding: '23.00',
      credited: { amount: '100.00', currencyCode: 'EUR' },
      invoiceId: null,
    })
  })

  it('maps a credit memo list item with its invoice', () => {
    const row = mapBillingDocumentRow('credit_memo', {
      id: 'cm-1',
      credit_memo_number: 'CM-1',
      invoice_id: INVOICE_ID,
      invoice_number: 'INV-1',
      order_id: null,
    })
    expect(row).toMatchObject({ kind: 'credit_memo', number: 'CM-1', invoiceId: INVOICE_ID, invoiceNumber: 'INV-1', orderId: null, credited: null, outstanding: null })
  })
})

describe('buildBillingListQuery', () => {
  it('sends paging, sorting, search, order and filters', () => {
    const query = new URLSearchParams(buildBillingListQuery({
      page: 2,
      pageSize: 10,
      sorting: [{ id: 'issueDate', desc: true }],
      search: ' SO-1 ',
      filterValues: { status: 'paid', issueDate: { from: '2026-12-01', to: '2026-12-31' } },
      orderId: ORDER_ID,
    }))
    expect(Object.fromEntries(query.entries())).toEqual({
      page: '2',
      pageSize: '10',
      sortField: 'issueDate',
      sortDir: 'desc',
      search: 'SO-1',
      orderId: ORDER_ID,
      status: 'paid',
      issueDateFrom: '2026-12-01',
      issueDateTo: '2026-12-31',
    })
  })

  it('leaves out empty filters', () => {
    const query = new URLSearchParams(buildBillingListQuery({ page: 1, pageSize: 25, sorting: [], search: '', filterValues: { status: ' ' } }))
    expect(Object.fromEntries(query.entries())).toEqual({ page: '1', pageSize: '25' })
  })
})
