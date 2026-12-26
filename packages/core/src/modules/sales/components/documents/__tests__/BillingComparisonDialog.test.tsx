/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { BillingComparisonDialog } from '../BillingComparisonDialog'
import en from '../../../i18n/en.json'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const orderId = '8e6c34d8-4202-4de3-9177-e1cdbac2227b'

it('loads permitted references, submits signed terms, and renders a three-way difference', async () => {
  jest.mocked(apiCall)
    .mockResolvedValueOnce({
      ok: true, result: { status: 'ready', quote: [{ lineNumber: 1, name: 'Support package' }], billing: [] },
    } as never)
    .mockResolvedValueOnce({
      ok: true,
      result: { status: 'compared', differences: [
        { field: 'quantity', lineNumber: 1, quote: '2', signed: '2', billing: '3' },
      ] },
    } as never)

  renderWithProviders(<BillingComparisonDialog orderId={orderId} />, { dict: en })
  fireEvent.click(screen.getByRole('button', { name: 'Compare billing terms' }))
  const dialog = within(screen.getByRole('dialog'))
  await dialog.findByText('Line 1 · Support package')
  for (const [label, value] of Object.entries({
    'Currency code': 'USD',
    'Total discount (whole order)': '0',
    'Line number': '1',
    'Item name': 'Support package',
    'Quantity': '2',
    'Net unit price': '42.10',
    'Line discount (whole line)': '0',
  })) {
    fireEvent.change(dialog.getByLabelText(new RegExp(`^${label.replace(/[()]/g, '\\$&')}(?:\\s*\\*)?$`)), { target: { value } })
  }
  fireEvent.click(dialog.getByRole('button', { name: 'Compare', exact: true }))
  const row = within(await dialog.findByRole('row', { name: /Line 1.*Quantity/ }))
  expect(row.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Line 1 · Quantity', '2', '2', '3'])
  expect(jest.mocked(apiCall).mock.calls[0][0]).toBe(`/api/sales/billing-comparison?orderId=${orderId}`)
  expect(jest.mocked(apiCall).mock.calls[1][1]).toEqual(expect.objectContaining({
    method: 'POST',
    body: expect.stringContaining('"amount":"42.1"'),
  }))
})

it('shows an unavailable quote before collecting signed terms', async () => {
  jest.mocked(apiCall).mockResolvedValueOnce({ ok: true, result: { status: 'quote_unavailable' } } as never)
  renderWithProviders(<BillingComparisonDialog orderId={orderId} />, { dict: en })
  fireEvent.click(screen.getByRole('button', { name: 'Compare billing terms' }))
  expect(await screen.findByText('The original quote is unavailable for comparison.')).toBeVisible()
  expect(screen.queryByLabelText('Currency code', { exact: false })).not.toBeInTheDocument()
})
