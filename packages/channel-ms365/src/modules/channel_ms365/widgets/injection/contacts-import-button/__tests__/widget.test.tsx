/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import ContactsImportButtonWidget from '../widget.client'
import widget from '../widget'

type ApiResponse = { ok: boolean; status: number; result: unknown }

const mockApiCall = jest.fn<Promise<ApiResponse>, [string, RequestInit?]>()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string, init?: RequestInit) => mockApiCall(path, init),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))

function renderWidget() {
  return renderWithProviders(<ContactsImportButtonWidget context={{}} data={{}} />)
}

describe('contacts import toolbar button', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('requires the features the review page needs', () => {
    expect(widget.metadata.features).toEqual([
      'channel_ms365.contacts.import',
      'customers.people.manage',
      'customers.people.view',
      'customers.companies.view',
    ])
  })

  it.each([
    [{ contactsImportEnabled: true, canConfigure: false }],
    [{ contactsImportEnabled: false, canConfigure: true }],
  ])('renders the button when the summary allows it (%o)', async (summary) => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: summary })

    renderWidget()

    expect(await screen.findByTestId('channel-ms365-contacts-import-button')).toHaveAttribute('href', '/backend/channel_ms365/contacts-import')
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(mockApiCall.mock.calls[0][0]).toBe('/api/channel_ms365/contacts/status?summary=1')
  })

  it('renders nothing while the flag is off and the caller cannot configure it', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { contactsImportEnabled: false, canConfigure: false } })

    renderWidget()

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('channel-ms365-contacts-import-button')).not.toBeInTheDocument()
  })

  it('renders nothing when the summary cannot be read', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 400, result: { error: 'Select an organization', code: 'organization_scope_required' } })

    renderWidget()

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('channel-ms365-contacts-import-button')).not.toBeInTheDocument()
  })
})
