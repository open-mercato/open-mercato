/** @jest-environment jsdom */
import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import type { DataTableExportConfig } from '@open-mercato/ui/backend/DataTable'

let mockSearchParams = new URLSearchParams()
let mockExporter: DataTableExportConfig

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/users',
  useSearchParams: () => mockSearchParams,
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, filters, exporter }: {
    data: Array<{ id: string; email: string }>
    filters?: Array<{ id: string }>
    exporter: DataTableExportConfig
  }) => {
    mockExporter = exporter
    return (
      <div>
        <ul aria-label="Filters">{(filters ?? []).map((filter) => <li key={filter.id}>{filter.id}</li>)}</ul>
        {data.map((row) => <div key={row.id}>{row.email}</div>)}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

import UsersListPage from '../page'

function mockGrants(grantedFeatures: string[]) {
  jest.mocked(useBackendChrome).mockReturnValue({
    payload: { grantedFeatures } as unknown as ReturnType<typeof useBackendChrome>['payload'],
    isLoading: false,
    isReady: true,
    refresh: async () => {},
  })
}

function mockApi() {
  jest.mocked(apiCall).mockImplementation((url) => {
    const target = String(url)
    if (target.startsWith('/api/auth/users?')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        result: {
          items: [{ id: 'user-1', email: 'reader-visible@example.com', name: null, roles: [], organizationId: 'org', tenantId: 'tenant' }],
          total: 1,
          totalPages: 1,
        },
      }) as ReturnType<typeof apiCall>
    }
    if (target.startsWith('/api/auth/roles?')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        result: { items: [{ id: 'role-1', name: 'Employee' }] },
      }) as ReturnType<typeof apiCall>
    }
    return Promise.resolve({ ok: true, status: 200, result: { items: [] } }) as ReturnType<typeof apiCall>
  })
}

function calledUrls(prefix: string): string[] {
  return jest.mocked(apiCall).mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(prefix))
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return { ...renderWithProviders(<UsersListPage />, { queryClient }), queryClient }
}

describe('Users list optional role filter access', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockSearchParams = new URLSearchParams()
    mockApi()
  })

  it.each([
    { grants: ['auth.users.list'], expectedRoles: [] },
    { grants: ['auth.*'], expectedRoles: ['role-1'] },
  ])('exports visible columns and ordered IDs using the active role filter for $grants', async ({ grants, expectedRoles }) => {
    mockGrants(grants)
    mockSearchParams = new URLSearchParams('roleId=role-1')
    const { queryClient } = renderPage()
    await screen.findByText('reader-visible@example.com')
    const snapshot = {
      columns: [{ field: 'name', header: 'Name' }, { field: 'roles', header: 'Roles' }, { field: 'private', header: 'Private' }],
      rowIds: ['user-2', 'user-1'],
      rows: [],
    }
    const view = new URL(mockExporter.view?.getUrl?.('csv', snapshot) ?? '', 'http://localhost').searchParams
    expect(view.getAll('roleId')).toEqual(expectedRoles)
    expect(view.get('viewFields')).toBe('name,roles')
    expect(view.get('viewIds')).toBe('user-2,user-1')
    expect(view.has('ids')).toBe(false)
    expect(mockExporter.view?.getUrl?.('csv', { ...snapshot, rowIds: [] })).toBe('')
    const full = new URL(mockExporter.full?.getUrl?.('csv') ?? '', 'http://localhost').searchParams
    expect(full.getAll('roleId')).toEqual(expectedRoles)
    expect(full.get('all')).toBe('true')
    expect(full.has('viewIds')).toBe(false)
    expect(full.has('viewFields')).toBe(false)
    queryClient.clear()
  })

  it('never requests roles and hides the role filter for a reader without auth.roles.list', async () => {
    mockGrants(['auth.users.list', 'directory.organizations.view'])
    mockSearchParams = new URLSearchParams('roleId=role-1')
    const { queryClient } = renderPage()
    await screen.findByText('reader-visible@example.com')
    expect(calledUrls('/api/auth/roles')).toEqual([])
    expect(screen.queryByText('roles')).not.toBeInTheDocument()
    expect(screen.getByText('organizationId')).toBeInTheDocument()
    const usersUrls = calledUrls('/api/auth/users?')
    expect(usersUrls.length).toBeGreaterThan(0)
    for (const url of usersUrls) {
      expect(new URL(url, 'http://localhost').searchParams.getAll('roleId')).toEqual([])
    }
    queryClient.clear()
  })

  it('keeps the role filter and URL role scoping for a reader granted roles through a wildcard', async () => {
    mockGrants(['auth.*'])
    mockSearchParams = new URLSearchParams('roleId=role-1')
    const { queryClient } = renderPage()
    await screen.findByText('reader-visible@example.com')
    await waitFor(() => expect(calledUrls('/api/auth/roles').length).toBeGreaterThan(0))
    expect(screen.getByText('roles')).toBeInTheDocument()
    const usersUrls = calledUrls('/api/auth/users?')
    expect(new URL(usersUrls[usersUrls.length - 1], 'http://localhost').searchParams.getAll('roleId')).toEqual(['role-1'])
    queryClient.clear()
  })
})
