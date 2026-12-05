/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ContactsImportGate } from '../ContactsImportGate'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string) => mockApiCall(path),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/use-connect-channel', () => ({
  useConnectChannel: () => ({ connect: jest.fn(), pending: false }),
}))

function gateElement() {
  return screen.getByTestId('contacts-import-gate')
}

describe('ContactsImportGate', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { items: [{ id: 'org-2', name: 'Branch B' }] } })
  })

  it('tells the user to remove and reconnect a mailbox connected without an organization', () => {
    renderWithProviders(<ContactsImportGate gate={{ kind: 'channel_without_organization' }} canConfigure={false} />)
    expect(gateElement()).toHaveAttribute('data-gate', 'channel_without_organization')
    expect(gateElement()).toHaveTextContent('Your mailbox is not connected to an organization')
    expect(screen.getByRole('link', { name: 'Open communication channels' })).toHaveAttribute('href', '/backend/profile/communication-channels')
  })

  it('links administrators to the integration settings when contacts import is disabled', () => {
    const { rerender } = renderWithProviders(<ContactsImportGate gate={{ kind: 'contacts_import_disabled' }} canConfigure />)
    expect(screen.getByRole('link', { name: 'Open Microsoft 365 settings' })).toHaveAttribute('href', '/backend/integrations/channel_ms365')
    rerender(<ContactsImportGate gate={{ kind: 'contacts_import_disabled' }} canConfigure={false} />)
    expect(screen.queryByRole('link', { name: 'Open Microsoft 365 settings' })).not.toBeInTheDocument()
  })

  it('asks for a single organization on organization_scope_required', () => {
    renderWithProviders(<ContactsImportGate gate={{ kind: 'organization_scope_required' }} canConfigure={false} />)
    expect(gateElement()).toHaveAttribute('data-gate', 'organization_scope_required')
    expect(gateElement()).toHaveTextContent('Select an organization')
  })

  it('names the organization the mailbox is connected in', async () => {
    renderWithProviders(<ContactsImportGate gate={{ kind: 'channel_in_other_organization', organizationId: 'org-2' }} canConfigure={false} />)
    expect(await screen.findByText(/Your mailbox is connected in Branch B/)).toBeInTheDocument()
  })

  it('offers a reconnect for reauth_required', () => {
    renderWithProviders(<ContactsImportGate gate={{ kind: 'reauth_required' }} canConfigure={false} />)
    expect(screen.getByRole('button', { name: 'Reconnect Microsoft 365' })).toBeInTheDocument()
  })
})
