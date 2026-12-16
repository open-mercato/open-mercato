import { toDecimal } from '@open-mercato/shared/lib/decimal'
import {
  APPLIED_TO_INVOICE_OUTSTANDING_KEY,
  applyCreditMemoToInvoiceOutstanding,
  applyPaymentsToRecurringInvoices,
  releaseCreditMemoFromInvoiceOutstanding,
} from '../recurringMoney'
import type { SalesCreditMemo, SalesInvoice } from '../../data/entities'

const invoice = (id: string, periodIndex: number, gross: string, credited = '0') => ({
  id,
  periodIndex,
  grandTotalGross: toDecimal(gross),
  creditedGross: toDecimal(credited),
})

function summarize(result: ReturnType<typeof applyPaymentsToRecurringInvoices>) {
  return {
    invoices: result.invoices.map((entry) => ({ id: entry.id, paid: entry.paid.toString(), outstanding: entry.outstanding.toString() })),
    outstanding: result.outstanding.toString(),
    remainingCredit: result.remainingCredit.toString(),
  }
}

describe('applyPaymentsToRecurringInvoices', () => {
  const invoices = [invoice('INV-2', 1, '100'), invoice('INV-1', 0, '100')]

  it('leaves out allocations to another invoice of the order and returns explicit excess to the pool', () => {
    const result = applyPaymentsToRecurringInvoices({
      invoices,
      allocations: [
        { invoiceId: 'SETUP-FEE', amount: toDecimal(40) },
        { invoiceId: 'INV-2', amount: toDecimal(130) },
      ],
      paidTotal: toDecimal(170),
      refundedTotal: toDecimal(0),
    })
    expect(summarize(result).invoices).toEqual([
      { id: 'INV-1', paid: '30', outstanding: '70' },
      { id: 'INV-2', paid: '100', outstanding: '0' },
    ])
  })

  it('orders invoices by period even when numbers do not sort', () => {
    const result = applyPaymentsToRecurringInvoices({
      invoices: [invoice('INV-10', 1, '100'), invoice('INV-9', 0, '100')],
      allocations: [],
      paidTotal: toDecimal(100),
      refundedTotal: toDecimal(0),
    })
    expect(summarize(result).invoices[0]).toEqual({ id: 'INV-9', paid: '100', outstanding: '0' })
  })

  it('pays the oldest invoice first', () => {
    const result = applyPaymentsToRecurringInvoices({ invoices, allocations: [], paidTotal: toDecimal(100), refundedTotal: toDecimal(0) })
    expect(summarize(result)).toEqual({
      invoices: [
        { id: 'INV-1', paid: '100', outstanding: '0' },
        { id: 'INV-2', paid: '0', outstanding: '100' },
      ],
      outstanding: '100',
      remainingCredit: '0',
    })
  })

  it('splits a payment across invoices and keeps an overpayment as credit', () => {
    const result = applyPaymentsToRecurringInvoices({ invoices, allocations: [], paidTotal: toDecimal(250), refundedTotal: toDecimal(0) })
    expect(summarize(result).outstanding).toBe('0')
    expect(summarize(result).remainingCredit).toBe('50')
  })

  it('honours allocations that name an invoice before applying the rest', () => {
    const result = applyPaymentsToRecurringInvoices({
      invoices,
      allocations: [{ invoiceId: 'INV-2', amount: toDecimal(100) }, { invoiceId: null, amount: toDecimal(50) }],
      paidTotal: toDecimal(150),
      refundedTotal: toDecimal(0),
    })
    expect(summarize(result).invoices).toEqual([
      { id: 'INV-1', paid: '50', outstanding: '50' },
      { id: 'INV-2', paid: '100', outstanding: '0' },
    ])
  })

  it('reduces what is owed by credit memos and what was paid by refunds', () => {
    const result = applyPaymentsToRecurringInvoices({
      invoices: [invoice('INV-1', 0, '100', '30'), invoice('INV-2', 1, '100')],
      allocations: [],
      paidTotal: toDecimal(100),
      refundedTotal: toDecimal(10),
    })
    expect(summarize(result).invoices).toEqual([
      { id: 'INV-1', paid: '70', outstanding: '0' },
      { id: 'INV-2', paid: '20', outstanding: '80' },
    ])
  })

  it('floors a fully credited invoice at zero', () => {
    const result = applyPaymentsToRecurringInvoices({
      invoices: [invoice('INV-1', 0, '100', '150')],
      allocations: [],
      paidTotal: toDecimal(0),
      refundedTotal: toDecimal(0),
    })
    expect(summarize(result).outstanding).toBe('0')
  })
})

describe('credit memos against non-recurring invoices', () => {
  it('takes the memo off the outstanding, records it, and gives exactly that back', () => {
    const target = { outstandingAmount: '80', updatedAt: new Date(0) } as unknown as SalesInvoice
    const memo = { grandTotalGrossAmount: '100', metadata: { source: 'manual' } } as unknown as SalesCreditMemo
    applyCreditMemoToInvoiceOutstanding(memo, target)
    expect(target.outstandingAmount).toBe('0')
    expect(memo.metadata).toEqual({ source: 'manual', [APPLIED_TO_INVOICE_OUTSTANDING_KEY]: '80' })
    target.outstandingAmount = '5'
    expect(releaseCreditMemoFromInvoiceOutstanding(memo.metadata, target)).toBe(true)
    expect(target.outstandingAmount).toBe('85')
  })

  it('gives nothing back for a memo that never reduced the invoice', () => {
    const target = { outstandingAmount: '40', updatedAt: new Date(0) } as unknown as SalesInvoice
    expect(releaseCreditMemoFromInvoiceOutstanding({}, target)).toBe(false)
    expect(target.outstandingAmount).toBe('40')
  })
})
