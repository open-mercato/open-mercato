/** @jest-environment jsdom */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { PortalProvider } from '@open-mercato/ui/portal/PortalContext'
import PortalLoginPage from '../frontend/[orgSlug]/portal/login/page'

const apiCallMock = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => apiCallMock(...args) }))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({ InjectionSpot: () => null }))

it.each([
  [{}, false],
  [{ tenantId: 'tenant-1' }, false],
  [{ organizationId: 'org-1' }, false],
  [{ tenantId: 'tenant-1', organizationId: 'org-1' }, true],
])('uses actual provider server data to gate the initial login form: %j', (initialTenant, valid) => {
  const { queryByLabelText, queryByText, queryByRole } = renderWithProviders(
    <PortalProvider orgSlug="acme" initialAuth={null} initialTenant={initialTenant}>
      <PortalLoginPage params={{ orgSlug: 'acme' }} />
    </PortalProvider>,
  )
  expect(!!queryByLabelText(/email/i)).toBe(valid)
  expect(!!queryByRole('link', { name: /sign up/i })).toBe(valid)
  expect(!!queryByText(/organization not found/i)).toBe(!valid)
  expect(apiCallMock).not.toHaveBeenCalled()
})

it('keeps unresolved client state loading instead of showing the form or not-found', () => {
  const { queryByLabelText, queryByText } = renderWithProviders(
    <PortalProvider orgSlug="acme" initialAuth={null}>
      <PortalLoginPage params={{ orgSlug: 'acme' }} />
    </PortalProvider>,
  )
  expect(queryByLabelText(/email/i)).toBeNull()
  expect(queryByText(/organization not found/i)).toBeNull()
})
