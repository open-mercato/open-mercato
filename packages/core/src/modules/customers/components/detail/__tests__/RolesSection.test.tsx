/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { RolesSection } from '../RolesSection'

const readApiResultOrThrowMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const apiCallMock = jest.fn()
const reportErrorMock = jest.fn()
const scopedHeadersLog: Array<Record<string, string>> = []
let mockGrantedFeatures: string[]

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportErrorMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    scopedHeadersLog.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: { grantedFeatures: mockGrantedFeatures },
    isReady: true,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../RoleAssignmentRow', () => ({
  RoleAssignmentRow: ({ role, roleTypeLabel, onChangeUser }: { role: { id: string; userName?: string }; roleTypeLabel: string; onChangeUser?: () => void }) => (
    <div>
      <span>{roleTypeLabel}</span>
      <span>{role.userName}</span>
      <button type="button" onClick={onChangeUser}>{`change-${role.id}`}</button>
    </div>
  ),
}))

jest.mock('../AssignRoleDialog', () => ({
  AssignRoleDialog: ({
    open,
    roleTypes,
    editingAssignment,
    onAssign,
    onReassign,
    onClose,
  }: {
    open: boolean
    roleTypes: Array<{ value: string; label: string }>
    editingAssignment?: { id: string; roleType: string; userId: string; userName?: string } | null
    onAssign?: (roleType: string, userId: string) => Promise<void>
    onReassign?: (assignmentId: string, userId: string) => Promise<void>
    onClose?: () => void
  }) => {
    if (!open) return null
    return (
      <div>
        {roleTypes.map((roleType) => (
          <div key={roleType.value}>{roleType.label}</div>
        ))}
        {editingAssignment ? (
          <>
            <span>{`Currently: ${editingAssignment.userName}`}</span>
            <button
              type="button"
              onClick={() => {
                onReassign?.(editingAssignment.id, 'user-2')
                  .then(() => onClose?.())
                  .catch(() => undefined)
              }}
            >
              {`reassign-${editingAssignment.id}`}
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => {
              onAssign?.('account_manager', 'user-2')
                .then(() => onClose?.())
                .catch(() => undefined)
            }}
          >
            create-mode
          </button>
        )}
      </div>
    )
  },
}))

describe('RolesSection', () => {
  beforeEach(() => {
    mockGrantedFeatures = ['customers.roles.view', 'customers.people.view', 'customers.roles.manage', 'customers.settings.manage']
    reportErrorMock.mockReset()
    scopedHeadersLog.length = 0
    jest.mocked(surfaceRecordConflict).mockReset()
    jest.mocked(surfaceRecordConflict).mockReturnValue(false)
    jest.mocked(flash).mockClear()
    apiCallOrThrowMock.mockReset()
    apiCallOrThrowMock.mockResolvedValue({})
    apiCallMock.mockReset()
    apiCallMock.mockResolvedValue({ ok: false, status: 404, result: null })
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') {
        return { items: [] }
      }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return { items: [] }
      }
      return { items: [] }
    })
  })

  it('keeps role assignments readable without exposing create actions to viewers', async () => {
    mockGrantedFeatures = ['customers.roles.view', 'customers.people.view']
    readApiResultOrThrowMock.mockImplementation(async (path: string) => path.endsWith('/roles')
      ? { items: [{ id: 'role-1', roleType: 'decision_maker', userId: 'user-1', userName: 'Employee' }] }
      : { items: [{ id: 'type-1', value: 'account_manager', label: 'Account manager' }] })

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" />)

    expect(await screen.findByText('Employee')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Choose person' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Assign role' })).not.toBeInTheDocument()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('resolves all assigned names in one roster request without holding the cards or dialog', async () => {
    mockGrantedFeatures.push('customers.roles.manage')
    readApiResultOrThrowMock.mockResolvedValueOnce({ items: [
      { id: 'role-1', roleType: 'decision_maker', userId: 'user-1', userName: 'Employee' },
      { id: 'role-2', roleType: 'account_manager', userId: 'user-2', userName: 'Admin' },
    ] })
    let finishRoster = () => {}
    apiCallMock.mockReturnValueOnce(new Promise((resolve) => {
      finishRoster = () => resolve({ ok: true, result: { items: [
        { userId: 'other-user', displayName: 'Other person' },
        { userId: 'user-1', displayName: 'Priya Nair' },
        { userId: 'user-2', displayName: 'Marta Lopez' },
      ] } })
    }))

    renderWithProviders(<RolesSection entityType="person" entityId="person-1" />)

    expect(await screen.findByText('Employee')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'change-role-1' }))
    expect(screen.getByText('Currently: Employee')).toBeInTheDocument()

    finishRoster()
    expect(await screen.findByText('Currently: Priya Nair')).toBeInTheDocument()
    expect(screen.getByText('Priya Nair')).toBeInTheDocument()
    expect(screen.getByText('Marta Lopez')).toBeInTheDocument()
    expect(screen.queryByText('Employee')).not.toBeInTheDocument()
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('searches only for unmatched assignees when the roster has more than one page', async () => {
    mockGrantedFeatures.push('customers.roles.manage')
    readApiResultOrThrowMock.mockResolvedValueOnce({ items: [
      { id: 'role-1', roleType: 'decision_maker', userId: 'user-1', userEmail: 'employee@example.com' },
      { id: 'role-2', roleType: 'account_manager', userId: 'user-2', userEmail: 'admin@example.com' },
    ] })
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { total: 1000, items: [
      { userId: 'user-1', displayName: 'Priya Nair' },
      ...Array.from({ length: 99 }, (_, index) => ({ userId: `staff-${index}`, displayName: 'Other person' })),
    ] } })
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [
      { userId: 'other-user', displayName: 'Other person' },
      { userId: 'user-2', displayName: 'Marta Lopez' },
    ] } })

    renderWithProviders(<RolesSection entityType="person" entityId="person-1" />)

    expect(await screen.findByText('Marta Lopez')).toBeInTheDocument()
    expect(screen.getByText('Priya Nair')).toBeInTheDocument()
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(apiCallMock).toHaveBeenLastCalledWith(
      '/api/staff/team-members/assignable?page=1&pageSize=100&search=admin%40example.com',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
  })

  it.each([404, 403])('keeps the account name when the roster returns %s', async (status) => {
    mockGrantedFeatures.push('customers.roles.manage')
    readApiResultOrThrowMock.mockResolvedValueOnce({ items: [{
      id: 'role-1', roleType: 'decision_maker', userId: 'user-1', userName: 'Employee', userEmail: 'employee@example.com',
    }] })
    apiCallMock.mockResolvedValueOnce({ ok: false, status, result: null })

    renderWithProviders(<RolesSection entityType="person" entityId="person-1" />)

    expect(await screen.findByText('Employee')).toBeInTheDocument()
    expect(apiCallMock).toHaveBeenCalledWith('/api/staff/team-members/assignable?page=1&pageSize=100', expect.objectContaining({
      headers: { 'x-om-forbidden-redirect': '0' },
    }))
    expect(flash).not.toHaveBeenCalled()
  })

  it.each(['company', 'person'] as const)('skips role and dictionary requests without roles view access for a %s', (entityType) => {
    mockGrantedFeatures = ['customers.companies.*', 'customers.people.view']

    const { container } = renderWithProviders(<RolesSection entityType={entityType} entityId="entity-restricted" />)

    expect(container).toBeEmptyDOMElement()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
    expect(flash).not.toHaveBeenCalled()
  })

  it('honors wildcard roles access without requesting a dictionary the viewer cannot read', async () => {
    mockGrantedFeatures = ['customers.companies.view', 'customers.roles.*']

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    expect(await screen.findByText('Roles at Acme')).toBeInTheDocument()
    expect(readApiResultOrThrowMock).toHaveBeenCalledWith('/api/customers/companies/company-1/roles')
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith('/api/customers/dictionaries/customer-role-types')
  })

  it.each(['company', 'person'] as const)('shows one configuration link when the role type dictionary is empty for a %s', async (entityType) => {
    renderWithProviders(
      <RolesSection
        entityType={entityType}
        entityId={`${entityType}-1`}
      />,
    )

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/dictionaries/customer-role-types',
        )
    })

    const emptyState = (await screen.findByText('No role types configured')).closest('[data-slot="empty-state"]')
    const configureLink = screen.getByRole('link', { name: 'Configure role types' })

    expect(emptyState).toContainElement(configureLink)
    expect(configureLink).toHaveAttribute('href', '/backend/config/customers#customer-dictionary-customer-role-types')
    expect(screen.queryByRole('button', { name: 'Assign role' })).not.toBeInTheDocument()
  })

  it.each([
    { canManageRoleTypes: false, expectedLinks: 0 },
    { canManageRoleTypes: true, expectedLinks: 1 },
  ])('shows $expectedLinks configuration links for an assignment without a configured role type', async ({
    canManageRoleTypes,
    expectedLinks,
  }) => {
    if (!canManageRoleTypes) {
      mockGrantedFeatures = mockGrantedFeatures.filter((feature) => feature !== 'customers.settings.manage')
    }
    readApiResultOrThrowMock.mockImplementation(async (path: string) => ({
      items: path === '/api/customers/companies/company-1/roles'
        ? [{ id: 'role-1', roleType: 'account_manager', userId: 'user-1' }]
        : [],
    }))

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" />)

    expect(await screen.findByRole('button', { name: 'change-role-1' })).toBeInTheDocument()
    const configureLinks = screen.queryAllByRole('link', { name: 'Configure role types' })
    expect(configureLinks).toHaveLength(expectedLinks)
    for (const link of configureLinks) {
      expect(link).toHaveAttribute('href', '/backend/config/customers#customer-dictionary-customer-role-types')
    }
    expect(screen.queryByText('No role types configured')).not.toBeInTheDocument()
  })

  it('renders the person-scoped group title "My roles with {name}"', async () => {
    renderWithProviders(
      <RolesSection
        entityType="person"
        entityId="person-1"
        entityName="Sarah Mitchell"
      />,
    )

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalled()
    })

    expect(await screen.findByText('My roles with Sarah Mitchell')).toBeInTheDocument()
  })

  it('renders the company-scoped group title "Roles at {name}"', async () => {
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-acme/roles') return { items: [] }
      if (path === '/api/customers/dictionaries/customer-role-types') return { items: [] }
      return { items: [] }
    })

    renderWithProviders(
      <RolesSection
        entityType="company"
        entityId="company-acme"
        entityName="Acme Corp"
      />,
    )

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalled()
    })

    expect(await screen.findByText('Roles at Acme Corp')).toBeInTheDocument()
  })

  it('falls back to a generic name when entityName is absent', async () => {
    renderWithProviders(
      <RolesSection entityType="person" entityId="person-2" />,
    )
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
    expect(await screen.findByText('My roles with this person')).toBeInTheDocument()
  })

  it.each([
    { entityType: 'person' as const, entityId: 'person-long', expectedPrefix: 'My roles with ' },
    { entityType: 'company' as const, entityId: 'company-long', expectedPrefix: 'Roles at ' },
  ])('wraps long unbroken display names in the $entityType roles section title (#10269)', async ({
    entityType,
    entityId,
    expectedPrefix,
  }) => {
    const unbrokenName = `QA-${'A'.repeat(70)}`
    renderWithProviders(
      <RolesSection
        entityType={entityType}
        entityId={entityId}
        entityName={unbrokenName}
      />,
    )

    const title = await screen.findByText(`${expectedPrefix}${unbrokenName}`)
    expect(title).toHaveClass('min-w-0', 'wrap-anywhere')
    expect(title.parentElement).toHaveClass('min-w-0')
    expect(title.parentElement?.parentElement).toHaveClass('min-w-0')
  })

  function mockRolesAndTypes(roles: Array<{ id: string; roleType: string; userId: string }>) {
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') return { items: roles }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return {
          items: [
            { id: 'rt-1', value: 'account_manager', label: 'Account manager' },
            { id: 'rt-2', value: 'service_owner', label: 'Service owner' },
          ],
        }
      }
      return { items: [] }
    })
  }

  it('keeps the contact role label on an assignment made before staff role types, without offering contact roles', async () => {
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') {
        return { items: [{ id: 'role-1', roleType: 'budget_holder', userId: 'user-1', userName: 'Employee' }] }
      }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return { items: [{ id: 'rt-1', value: 'sales_owner', label: 'Sales Owner' }] }
      }
      if (path === '/api/customers/dictionaries/person-company-roles') {
        return {
          items: [
            { id: 'cr-1', value: 'budget_holder', label: 'Budget holder' },
            { id: 'cr-2', value: 'influencer', label: 'Influencer' },
          ],
        }
      }
      return { items: [] }
    })
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    expect(await screen.findByText('Budget holder')).toBeInTheDocument()
    expect(screen.getByText('Sales Owner')).toBeInTheDocument()
    expect(screen.queryByText('Influencer')).not.toBeInTheDocument()
  })

  it('does not load contact roles when every assignment uses a staff role type', async () => {
    mockRolesAndTypes([{ id: 'role-1', roleType: 'account_manager', userId: 'user-1' }])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    expect(await screen.findByText('Service owner')).toBeInTheDocument()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith('/api/customers/dictionaries/person-company-roles')
  })

  it('offers Assign role only while an unassigned role type remains (#7490)', async () => {
    mockRolesAndTypes([{ id: 'role-1', roleType: 'account_manager', userId: 'user-1' }])
    const { unmount } = renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)
    expect(await screen.findByRole('button', { name: 'Assign role' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add role' })).not.toBeInTheDocument()
    unmount()

    mockRolesAndTypes([
      { id: 'role-1', roleType: 'account_manager', userId: 'user-1' },
      { id: 'role-2', roleType: 'service_owner', userId: 'user-2' },
    ])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)
    await screen.findByText('change-role-2')
    expect(screen.queryByRole('button', { name: 'Assign role' })).not.toBeInTheDocument()
  })

  it('opens the shared dialog in reassign mode from Change user and saves with PUT (#7490)', async () => {
    mockRolesAndTypes([{ id: 'role-1', roleType: 'account_manager', userId: 'user-1' }])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByText('change-role-1'))
    fireEvent.click(await screen.findByText('reassign-role-1'))

    await waitFor(() => {
      expect(apiCallOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/companies/company-1/roles?roleId=role-1',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ userId: 'user-2' }) }),
      )
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalledWith(
      '/api/customers/companies/company-1/roles',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('opens the shared dialog in create mode from Assign role (#7490)', async () => {
    mockRolesAndTypes([])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Assign role' }))
    expect(await screen.findByText('create-mode')).toBeInTheDocument()
  })

  it('reports a failed assignment to telemetry and still surfaces it to the user (#7490)', async () => {
    const failure = new Error('assign failed')
    apiCallOrThrowMock.mockRejectedValue(failure)
    mockRolesAndTypes([])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assign role' }))
    fireEvent.click(await screen.findByText('create-mode'))

    await waitFor(() => {
      expect(reportErrorMock).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.role_assign_failed' })
    })
    expect(flash).toHaveBeenCalledWith('Failed to assign role', 'error')
  })

  it('reports a failed reassignment to telemetry and still surfaces it to the user (#7490)', async () => {
    const failure = new Error('reassign failed')
    apiCallOrThrowMock.mockRejectedValue(failure)
    mockRolesAndTypes([{ id: 'role-1', roleType: 'account_manager', userId: 'user-1' }])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByText('change-role-1'))
    fireEvent.click(await screen.findByText('reassign-role-1'))

    await waitFor(() => {
      expect(reportErrorMock).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.role_reassign_failed' })
    })
    expect(flash).toHaveBeenCalledWith('Failed to update role assignment.', 'error')
  })

  it('still flashes the failure when telemetry itself throws (#7490)', async () => {
    reportErrorMock.mockImplementation(() => {
      throw new Error('telemetry unavailable')
    })
    apiCallOrThrowMock.mockRejectedValue(new Error('assign failed'))
    mockRolesAndTypes([])
    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assign role' }))
    fireEvent.click(await screen.findByText('create-mode'))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith('Failed to assign role', 'error')
    })
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
  })

  it('shows the server 409 reason, refreshes the cards, and closes the dialog on stale assign (#8880)', async () => {
    let rolesFetches = 0
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') {
        rolesFetches += 1
        return {
          items: rolesFetches === 1
            ? []
            : [{ id: 'role-1', roleType: 'account_manager', userId: 'user-other', userName: 'Priya Nair' }],
        }
      }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return {
          items: [
            { id: 'rt-1', value: 'account_manager', label: 'Account manager' },
            { id: 'rt-2', value: 'service_owner', label: 'Service owner' },
          ],
        }
      }
      return { items: [] }
    })
    apiCallOrThrowMock.mockRejectedValueOnce(
      Object.assign(new Error('Role type already assigned for this entity'), { status: 409 }),
    )

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assign role' }))
    fireEvent.click(await screen.findByText('create-mode'))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith(
        'Role type already assigned for this entity. Showing the latest assignments.',
        'error',
      )
    })
    expect(await screen.findByText('Priya Nair')).toBeInTheDocument()
    expect(screen.queryByText('create-mode')).not.toBeInTheDocument()
    expect(rolesFetches).toBe(2)
  })

  it('shows the server 404 reason, refreshes the cards, and closes the dialog on stale reassign (#8880)', async () => {
    let rolesFetches = 0
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') {
        rolesFetches += 1
        return {
          items: rolesFetches === 1
            ? [{ id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Ada Lovelace' }]
            : [],
        }
      }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return {
          items: [{ id: 'rt-1', value: 'account_manager', label: 'Account manager' }],
        }
      }
      return { items: [] }
    })
    apiCallOrThrowMock.mockRejectedValueOnce(
      Object.assign(new Error('Role not found'), { status: 404 }),
    )

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByText('change-role-1'))
    fireEvent.click(await screen.findByText('reassign-role-1'))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith(
        'Role not found. Showing the latest assignments.',
        'error',
      )
    })
    await waitFor(() => {
      expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument()
    })
    expect(screen.queryByText('reassign-role-1')).not.toBeInTheDocument()
    expect(rolesFetches).toBe(2)
  })

  it('surfaces the server 400 validation reason and keeps the dialog open (#8880)', async () => {
    let rolesFetches = 0
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') {
        rolesFetches += 1
        return { items: [] }
      }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return { items: [{ id: 'rt-1', value: 'account_manager', label: 'Account manager' }] }
      }
      return { items: [] }
    })
    apiCallOrThrowMock.mockRejectedValueOnce(
      Object.assign(new Error('Validation failed'), {
        status: 400,
        fieldErrors: { roleType: 'Role type is not configured in the dictionary' },
      }),
    )

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assign role' }))
    fireEvent.click(await screen.findByText('create-mode'))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith('Role type is not configured in the dictionary', 'error')
    })
    expect(screen.getByText('create-mode')).toBeInTheDocument()
    expect(rolesFetches).toBe(1)
  })

  it('sends the dialog-open updatedAt snapshot on reassign and surfaces 409 conflicts via the conflict bar while refreshing (#8869)', async () => {
    const initialVersion = '2026-12-01T10:00:00.000Z'
    const refreshedVersion = '2026-12-01T10:00:05.000Z'
    let rolesFetches = 0
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/companies/company-1/roles') {
        rolesFetches += 1
        return {
          items: [
            rolesFetches === 1
              ? { id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Priya Nair', updatedAt: initialVersion }
              : { id: 'role-1', roleType: 'account_manager', userId: 'user-3', userName: 'Marta Lopez', updatedAt: refreshedVersion },
          ],
        }
      }
      if (path === '/api/customers/dictionaries/customer-role-types') {
        return { items: [{ id: 'rt-1', value: 'account_manager', label: 'Account manager' }] }
      }
      return { items: [] }
    })
    const conflict = Object.assign(new Error('record_modified'), {
      status: 409,
      body: {
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: refreshedVersion,
        expectedUpdatedAt: initialVersion,
      },
    })
    apiCallOrThrowMock.mockRejectedValueOnce(conflict)
    jest.mocked(surfaceRecordConflict).mockReturnValueOnce(true)

    renderWithProviders(<RolesSection entityType="company" entityId="company-1" entityName="Acme" />)

    fireEvent.click(await screen.findByText('change-role-1'))
    fireEvent.click(await screen.findByText('reassign-role-1'))

    await waitFor(() => {
      expect(scopedHeadersLog).toContainEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: initialVersion })
    })
    await waitFor(() => {
      expect(surfaceRecordConflict).toHaveBeenCalledWith(
        conflict,
        expect.any(Function),
        expect.objectContaining({ onRefresh: expect.any(Function) }),
      )
    })
    expect(await screen.findByText('Marta Lopez')).toBeInTheDocument()
    expect(screen.queryByText('reassign-role-1')).not.toBeInTheDocument()
    expect(flash).not.toHaveBeenCalled()
    expect(rolesFetches).toBe(2)
  })
})
