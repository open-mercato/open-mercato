/** @jest-environment jsdom */
import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { OrderBillingDocumentsSection } from '../OrderBillingDocumentsSection'

const mockTable = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string, fallback?: string) => fallback ?? key }))
jest.mock('../BillingDocumentsTable', () => ({
  BillingDocumentsTable: (props: { kind: string; orderId?: string; title?: React.ReactNode }) => {
    mockTable(props)
    return <section data-testid={`table-${props.kind}`}>{props.title}</section>
  },
}))

const ORDER_ID = '33333333-3333-4333-8333-333333333333'

afterEach(() => {
  cleanup()
  mockTable.mockClear()
})

describe('OrderBillingDocumentsSection', () => {
  it('lists the order invoices and credit memos', () => {
    render(<OrderBillingDocumentsSection orderId={ORDER_ID} canViewCreditMemos />)

    expect(screen.getByTestId('table-invoice')).toHaveTextContent('Invoices')
    expect(screen.getByTestId('table-credit_memo')).toHaveTextContent('Credit memos')
    expect(mockTable).toHaveBeenCalledWith(expect.objectContaining({ kind: 'invoice', orderId: ORDER_ID }))
    expect(mockTable).toHaveBeenCalledWith(expect.objectContaining({ kind: 'credit_memo', orderId: ORDER_ID }))
  })

  it('hides credit memos without the credit memo view feature', () => {
    render(<OrderBillingDocumentsSection orderId={ORDER_ID} canViewCreditMemos={false} />)

    expect(screen.getByTestId('table-invoice')).toBeInTheDocument()
    expect(screen.queryByTestId('table-credit_memo')).toBeNull()
  })
})
