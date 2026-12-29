/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const reportTelemetryErrorMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import { AclEditor } from '../AclEditor'

const ok = (result: unknown) => ({ ok: true, status: 200, response: new Response(), result })
const failed = { ok: false, status: 503, response: new Response(), result: null }
const employeeRoles = ['employee']

describe('AclEditor assigned roles loading', () => {
  let rolesResponses: Array<() => Promise<unknown>>

  beforeEach(() => {
    jest.clearAllMocks()
    rolesResponses = []
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/auth/roles')) {
        const next = rolesResponses.shift()
        if (!next) throw new Error('[internal] unexpected roles request')
        return next()
      }
      if (url === '/api/auth/features') return ok({ items: [], modules: [] })
      return ok({ hasCustomAcl: false, isSuperAdmin: false, features: [], organizations: null })
    })
  })

  function editor(userRoles = employeeRoles, tenantId = 'tenant-1') {
    return <AclEditor kind="user" targetId="user-1" canEditOrganizations={false} userRoles={userRoles} tenantId={tenantId} />
  }

  function renderEditor() {
    return renderWithProviders(editor(), { locale: 'en', dict: {} })
  }

  it.each([
    ['an error response', async () => failed, false],
    ['a network failure', async () => { throw new TypeError('Failed to fetch') }, true],
    ['a response without a role list', async () => ok({}), false],
  ])('tells the user the roles could not be loaded after %s and recovers on retry', async (_label, failure, shouldReport) => {
    rolesResponses.push(failure, async () => ok({ items: [{ id: 'role-employee', name: 'employee' }] }))
    renderEditor()

    expect(await screen.findByRole('alert')).toHaveTextContent('Assigned roles could not be loaded.')
    expect(screen.queryByRole('link', { name: 'employee' })).not.toBeInTheDocument()
    if (shouldReport) {
      expect(reportTelemetryErrorMock).toHaveBeenCalledTimes(1)
      expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to fetch' }),
        { module: 'auth', code: 'auth.assigned_roles_load_failed' },
      )
    } else {
      expect(reportTelemetryErrorMock).not.toHaveBeenCalled()
    }

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('link', { name: 'employee' })).toHaveAttribute('href', '/backend/roles/role-employee/edit')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(reportTelemetryErrorMock).toHaveBeenCalledTimes(shouldReport ? 1 : 0)
  })

  it('shows no error when the roles load', async () => {
    rolesResponses.push(async () => ok({ items: [{ id: 'role-employee', name: 'employee' }] }))
    renderEditor()

    expect(await screen.findByRole('link', { name: 'employee' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not show the previous tenant’s role links when the next lookup fails', async () => {
    rolesResponses.push(async () => ok({ items: [{ id: 'role-employee', name: 'employee' }] }), async () => failed)
    const { rerender } = renderEditor()

    expect(await screen.findByRole('link', { name: 'employee' })).toBeInTheDocument()
    rerender(editor(employeeRoles, 'tenant-2'))

    expect(screen.queryByRole('link', { name: 'employee' })).not.toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent('Assigned roles could not be loaded.')
    expect(apiCallMock).toHaveBeenCalledWith('/api/auth/roles?pageSize=100&tenantId=tenant-2')
  })

  it('clears the lookup error when the user has no assigned roles', async () => {
    rolesResponses.push(async () => failed)
    const { rerender } = renderEditor()

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    rerender(editor([]))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expect(apiCallMock.mock.calls.filter(([url]) => url.startsWith('/api/auth/roles'))).toHaveLength(1)
  })
})
