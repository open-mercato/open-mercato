/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import IntegrationDeliveriesWidget from '../widget.client'
import polish from '../../../../i18n/pl.json'

const mockApiCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, onRowClick }: { data: { id: string }[]; onRowClick: (row: { id: string }) => void }) => (
    <div>{data.map((row) => <button key={row.id} type="button" onClick={() => onRowClick(row)}>Open delivery</button>)}</div>
  ),
}))

describe('IntegrationDeliveriesWidget localization', () => {
  it('uses the Polish status and clipboard labels in the selected detail', async () => {
    const delivery = {
      id: 'delivery-1', webhookId: 'webhook-1', webhookName: 'Example', status: 'expired',
      payload: {}, responseBody: null, responseHeaders: {}, errorMessage: null,
    }
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { items: [delivery], total: 1, totalPages: 1 } })
      .mockResolvedValueOnce({ ok: true, result: delivery })
    render(<I18nProvider locale="pl" dict={polish}><IntegrationDeliveriesWidget context={{}} /></I18nProvider>)

    fireEvent.click(await screen.findByRole('button', { name: 'Open delivery' }))

    expect(await screen.findByText('Wygasła')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Kopiuj' })).toHaveLength(2)
    expect(screen.queryByText('expired')).toBeNull()
  })
})
