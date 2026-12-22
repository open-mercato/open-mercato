/** @jest-environment jsdom */
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const mockConfirm = jest.fn(async () => true)
const mockFlash = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, string>) =>
    Object.entries(params ?? {}).reduce((text, [name, value]) => text.replace(`{${name}}`, value), fallback ?? key),
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))

import BillingLedgerStatusWidget from '../injection/billing-ledger-status/widget.client'
import rowActionWidget from '../injection/billing-ledger-row-action/widget'
import columnWidget from '../injection/billing-ledger-column/widget'

const INVOICE_ID = '44444444-4444-4444-8444-444444444444'

afterEach(() => {
  cleanup()
  mockConfirm.mockClear()
  mockFlash.mockClear()
})

describe('example billing ledger status widget', () => {
  it('names its spot and posts only after confirmation, then reloads the document', async () => {
    const reload = jest.fn()
    render(<BillingLedgerStatusWidget context={{ kind: 'invoice', documentId: INVOICE_ID, canManage: true, reload }} data={{}} />)

    expect(screen.getByTestId('example-billing-ledger-status')).toHaveTextContent('detail:sales.invoice:header')
    await act(async () => {
      fireEvent.click(screen.getByTestId('example-billing-ledger-post'))
    })

    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockFlash).toHaveBeenCalledWith(expect.stringContaining('nothing was posted'), 'info')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('disables the action without manage access and ignores an unknown host', () => {
    const { rerender } = render(
      <BillingLedgerStatusWidget context={{ kind: 'credit_memo', documentId: INVOICE_ID, canManage: false, reload: jest.fn() }} data={{}} />,
    )
    expect(screen.getByTestId('example-billing-ledger-post')).toBeDisabled()

    rerender(<BillingLedgerStatusWidget context={{ kind: 'order', documentId: INVOICE_ID }} data={{}} />)
    expect(screen.queryByTestId('example-billing-ledger-status')).toBeNull()
  })
})

describe('example billing ledger list widgets', () => {
  it('opens the matching document page from either list', () => {
    const navigate = jest.fn()
    const [action] = rowActionWidget.rowActions
    action.onSelect({ id: INVOICE_ID, kind: 'invoice' }, { navigate })
    action.onSelect({ id: 'cm-1', kind: 'credit_memo' }, { navigate })

    expect(navigate).toHaveBeenNthCalledWith(1, `/backend/sales/invoices/${INVOICE_ID}`)
    expect(navigate).toHaveBeenNthCalledWith(2, '/backend/sales/credit-memos/cm-1')
  })

  it('counts whole days since the issue date', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-21T12:00:00.000Z'))
    try {
      const [column] = columnWidget.columns
      const cell = column.cell as (input: { getValue: () => unknown }) => string
      expect(cell({ getValue: () => '2026-12-11T00:00:00.000Z' })).toBe('10')
      expect(cell({ getValue: () => null })).toBe('—')
    } finally {
      jest.useRealTimers()
    }
  })
})
