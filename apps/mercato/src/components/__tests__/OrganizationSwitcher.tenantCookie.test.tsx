/**
 * @jest-environment jsdom
 *
 * Guard: the switcher must never leave a blank `om_selected_tenant` cookie behind.
 *
 * A blank value is meaningless for this cookie — there is no all-tenants sentinel to express and no
 * UI produces one. `resolveTenantOverride` used to read it as a deliberate "no tenant" override, so
 * `applySuperAdminScope` nulled the tenant for the whole session on super-admin accounts (which is
 * why ordinary accounts never saw it) and routes feeding that tenant into a uuid filter failed in
 * the driver. The server now ignores a blank value; these cases keep the writer from producing one
 * in the first place, so neither side depends on the other for the fix to hold.
 */
import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const apiCallMock = jest.fn()

const router = { refresh: jest.fn(), push: jest.fn() }
let mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
const emitOrganizationScopeChangedMock = jest.fn()
const syncHandlers = new Set<(detail: { onSettled?: (result: unknown) => void }) => void>()

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useRouter: () => router,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({
  OrganizationSelect: () => <div data-testid="organization-select" />,
}))

jest.mock('@open-mercato/core/modules/directory/components/TenantSelect', () => ({
  TenantSelect: () => <div data-testid="tenant-select" />,
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  confirmOrganizationSwitch: jest.fn(async () => true),
  emitOrganizationScopeChanged: (...args: unknown[]) => emitOrganizationScopeChangedMock(...args),
  subscribeOrganizationScopeSync: (handler: (detail: { onSettled?: (result: unknown) => void }) => void) => {
    syncHandlers.add(handler)
    return () => { syncHandlers.delete(handler) }
  },
}))

import OrganizationSwitcher from '../OrganizationSwitcher'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

function clearCookies() {
  for (const entry of document.cookie.split(';')) {
    const name = entry.split('=')[0]?.trim()
    if (name) document.cookie = `${name}=; path=/; max-age=0`
  }
}

function readCookie(name: string): string | null {
  for (const entry of document.cookie.split(';')) {
    const trimmed = entry.trim()
    if (trimmed.startsWith(`${name}=`)) {
      return trimmed.slice(name.length + 1)
    }
  }
  return null
}

const readTenantCookie = () => readCookie('om_selected_tenant')

// The organization cookie is written by the same `persistSelection` pass that used to write the
// blank tenant cookie, so its presence proves the load continuation actually ran.
const readSelectedOrgCookie = () => readCookie('om_selected_org')

function mockSwitcherPayload(payload: Record<string, unknown>) {
  // jsdom has no global Response; the component only reads `ok`/`status`/`result` on success.
  apiCallMock.mockResolvedValue({ ok: true, status: 200, result: payload })
}

describe('OrganizationSwitcher tenant cookie', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearCookies()
    syncHandlers.clear()
    mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
  })

  it('does not write a blank cookie when the switcher resolves no tenant', async () => {
    mockSwitcherPayload({
      items: [],
      selectedId: null,
      canManage: true,
      tenantId: null,
      tenants: [],
      isSuperAdmin: true,
    })

    render(<OrganizationSwitcher />)

    // The blank write happened in the continuation after `apiCall` resolved, so the assertion has
    // to run against a settled tree — otherwise "no cookie" is just the state before the load ran.
    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    await waitFor(() => expect(readSelectedOrgCookie()).not.toBeNull())
    await act(async () => {})

    expect(readTenantCookie()).toBeNull()
  })

  it('clears a cookie an earlier build left blank', async () => {
    document.cookie = `om_selected_tenant=; path=/; max-age=${60 * 60 * 24 * 30}`
    expect(readTenantCookie()).toBe('')

    mockSwitcherPayload({
      items: [],
      selectedId: null,
      canManage: true,
      tenantId: null,
      tenants: [],
      isSuperAdmin: true,
    })

    render(<OrganizationSwitcher />)

    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    await waitFor(() => expect(readTenantCookie()).toBeNull())
  })

  // The path a real poisoned browser takes. Now that the server ignores a blank cookie, the switcher
  // API answers with the actor's own tenant rather than `null`, so the blank cookie is overwritten
  // with that concrete id instead of being expired — the other direction of the same remediation.
  it('overwrites a legacy blank cookie with the tenant the switcher resolves', async () => {
    document.cookie = `om_selected_tenant=; path=/; max-age=${60 * 60 * 24 * 30}`
    expect(readTenantCookie()).toBe('')

    mockSwitcherPayload({
      items: [{ id: organizationId, name: 'Org', depth: 0, children: [] }],
      selectedId: organizationId,
      canManage: true,
      tenantId,
      tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
      isSuperAdmin: true,
    })

    render(<OrganizationSwitcher />)

    await waitFor(() => expect(readTenantCookie()).toBe(tenantId))
  })

  it('persists a resolved tenant', async () => {
    mockSwitcherPayload({
      items: [{ id: organizationId, name: 'Org', depth: 0, children: [] }],
      selectedId: organizationId,
      canManage: true,
      tenantId,
      tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
      isSuperAdmin: true,
    })

    render(<OrganizationSwitcher />)

    await waitFor(() => expect(readTenantCookie()).toBe(tenantId))
  })

  it('keeps the top-bar switcher expandable when the selected tenant has no organizations', async () => {
    mockSwitcherPayload({
      items: [],
      selectedId: null,
      canManage: false,
      canViewAllOrganizations: true,
      tenantId,
      tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
      isSuperAdmin: true,
    })

    render(<OrganizationSwitcher />)

    const switcher = await screen.findByRole('button', { name: /All organizations/ })
    fireEvent.click(switcher)

    expect(screen.getByText('No organizations')).toBeInTheDocument()
  })

  it('preserves __all__ instead of falling back to the first org when om_selected_org switches externally before load completes', async () => {
    const siblingOrganizationId = '33333333-3333-4333-8333-333333333333'
    document.cookie = `om_selected_tenant=${tenantId}; path=/; max-age=3600`
    document.cookie = `om_selected_org=${organizationId}; path=/; max-age=3600`

    apiCallMock.mockImplementationOnce(async () => {
      // Simulates an external update (another tab or Playwright addCookies) switching
      // om_selected_org to __all__ after mount; the request carries __all__ and the server
      // answers with selectedId: null.
      document.cookie = 'om_selected_org=__all__; path=/; max-age=3600'
      return {
        ok: true,
        status: 200,
        result: {
          items: [
            { id: siblingOrganizationId, name: 'Sibling Org', depth: 0, selectable: true, children: [] },
            { id: organizationId, name: 'Target Org', depth: 0, selectable: true, children: [] },
          ],
          selectedId: null,
          canManage: true,
          canViewAllOrganizations: true,
          tenantId,
          tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
          isSuperAdmin: true,
        },
      }
    })
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: siblingOrganizationId, name: 'Sibling Org', depth: 0, selectable: true, children: [] },
          { id: organizationId, name: 'Target Org', depth: 0, selectable: true, children: [] },
        ],
        selectedId: null,
        canManage: true,
        canViewAllOrganizations: true,
        tenantId,
        tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
        isSuperAdmin: true,
      },
    })

    render(<OrganizationSwitcher />)

    await screen.findByRole('button', { name: /All organizations/ })
    expect(readSelectedOrgCookie()).toBe('__all__')
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })

  it('shows the load error and preserves scope when both validation attempts become stale', async () => {
    const siblingOrganizationId = '33333333-3333-4333-8333-333333333333'
    document.cookie = `om_selected_tenant=${tenantId}; path=/; max-age=3600`
    document.cookie = `om_selected_org=${organizationId}; path=/; max-age=3600`

    const response = {
      ok: true,
      status: 200,
      result: {
        items: [{ id: organizationId, name: 'Previous organization', depth: 0, children: [] }],
        selectedId: organizationId,
        tenantId,
      },
    }
    apiCallMock
      .mockImplementationOnce(async () => {
        document.cookie = `om_selected_org=${siblingOrganizationId}; path=/; max-age=3600`
        return response
      })
      .mockImplementationOnce(async () => {
        document.cookie = 'om_selected_org=__all__; path=/; max-age=3600'
        return response
      })

    render(<OrganizationSwitcher />)

    expect(await screen.findByText('organizationSwitcher.error')).toBeInTheDocument()
    expect(screen.queryByText('organizationSwitcher.loading')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(readSelectedOrgCookie()).toBe('__all__')
    expect(readTenantCookie()).toBe(tenantId)
    expect(emitOrganizationScopeChangedMock).not.toHaveBeenCalled()
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('settles failure and recovers on a subsequent normal sync after two stale validation attempts', async () => {
    const siblingOrganizationId = '33333333-3333-4333-8333-333333333333'
    document.cookie = `om_selected_tenant=${tenantId}; path=/; max-age=3600`
    document.cookie = `om_selected_org=${organizationId}; path=/; max-age=3600`

    const staleResponse = {
      ok: true,
      status: 200,
      result: {
        items: [{ id: organizationId, name: 'Previous organization', depth: 0, selectable: true, children: [] }],
        selectedId: organizationId,
        tenantId,
      },
    }
    apiCallMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: {
          items: [{ id: organizationId, name: 'Acme Corp', depth: 0, selectable: true, children: [] }],
          selectedId: organizationId,
          canManage: false,
          tenantId,
          tenants: [{ id: tenantId, name: 'Acme Corp', isActive: true }],
          isSuperAdmin: true,
        },
      })
      .mockImplementationOnce(async () => {
        document.cookie = `om_selected_org=${siblingOrganizationId}; path=/; max-age=3600`
        return staleResponse
      })
      .mockImplementationOnce(async () => {
        document.cookie = 'om_selected_org=__all__; path=/; max-age=3600'
        return staleResponse
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: {
          items: [{ id: organizationId, name: 'Acme Corp', depth: 0, selectable: true, children: [] }],
          selectedId: null,
          canManage: false,
          canViewAllOrganizations: true,
          tenantId,
          tenants: [{ id: tenantId, name: 'Acme Corp', isActive: true }],
          isSuperAdmin: true,
        },
      })

    render(<OrganizationSwitcher />)
    await screen.findByRole('button', { name: 'organizationSwitcher.label: Acme Corp' })

    const failedSyncSettled = jest.fn()
    await act(async () => {
      for (const handler of syncHandlers) handler({ onSettled: failedSyncSettled })
    })

    expect(await screen.findByText('organizationSwitcher.error')).toBeInTheDocument()
    expect(screen.queryByText('organizationSwitcher.loading')).not.toBeInTheDocument()
    expect(failedSyncSettled).toHaveBeenCalledWith({ ok: false, scope: null })

    const recoveredSyncSettled = jest.fn()
    await act(async () => {
      for (const handler of syncHandlers) handler({ onSettled: recoveredSyncSettled })
    })

    await screen.findByRole('button', { name: /All organizations/ })
    expect(recoveredSyncSettled).toHaveBeenCalledWith({
      ok: true,
      scope: { organizationId: null, tenantId },
    })
  })

  it('does not overwrite an external __all__ cookie with a stale in-flight selectedId response', async () => {
    const siblingOrganizationId = '33333333-3333-4333-8333-333333333333'
    document.cookie = `om_selected_tenant=${tenantId}; path=/; max-age=3600`
    document.cookie = `om_selected_org=${organizationId}; path=/; max-age=3600`

    let resolveFirst!: (value: unknown) => void
    apiCallMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFirst = resolve
      }),
    )
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: siblingOrganizationId, name: 'Sibling Org', depth: 0, selectable: true, children: [] },
          { id: organizationId, name: 'Target Org', depth: 0, selectable: true, children: [] },
        ],
        selectedId: null,
        canManage: true,
        canViewAllOrganizations: true,
        tenantId,
        tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
        isSuperAdmin: true,
      },
    })

    render(<OrganizationSwitcher />)
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))

    // Cookie switches externally while the initial request (sent with organizationId) is in flight.
    document.cookie = 'om_selected_org=__all__; path=/; max-age=3600'

    await act(async () => {
      resolveFirst({
        ok: true,
        status: 200,
        result: {
          items: [
            { id: siblingOrganizationId, name: 'Sibling Org', depth: 0, selectable: true, children: [] },
            { id: organizationId, name: 'Target Org', depth: 0, selectable: true, children: [] },
          ],
          selectedId: organizationId,
          canManage: true,
          canViewAllOrganizations: true,
          tenantId,
          tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
          isSuperAdmin: true,
        },
      })
    })

    await screen.findByRole('button', { name: /All organizations/ })
    expect(readSelectedOrgCookie()).toBe('__all__')
  })

  it('syncs the header label and scope when another tab changed cookies and sync is requested', async () => {
    const tenantB = '99999999-9999-4999-8999-999999999999'
    const orgB = '88888888-8888-4888-8888-888888888888'
    document.cookie = `om_selected_tenant=${tenantId}; path=/; max-age=3600`
    document.cookie = `om_selected_org=${organizationId}; path=/; max-age=3600`

    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        items: [{ id: organizationId, name: 'Acme Corp', depth: 0, selectable: true, children: [] }],
        selectedId: organizationId,
        canManage: false,
        tenantId,
        tenants: [
          { id: tenantId, name: 'Acme Corp', isActive: true },
          { id: tenantB, name: 'QA Tenant B', isActive: true },
        ],
        isSuperAdmin: true,
      },
    })

    render(<OrganizationSwitcher />)
    await screen.findByRole('button', { name: 'organizationSwitcher.label: Acme Corp' })

    // Another tab switches the shared browser cookies to tenant B.
    document.cookie = `om_selected_tenant=${tenantB}; path=/; max-age=3600`
    document.cookie = `om_selected_org=${orgB}; path=/; max-age=3600`

    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        items: [{ id: orgB, name: 'QA Tenant B', depth: 0, selectable: true, children: [] }],
        selectedId: orgB,
        canManage: false,
        tenantId: tenantB,
        tenants: [
          { id: tenantId, name: 'Acme Corp', isActive: true },
          { id: tenantB, name: 'QA Tenant B', isActive: true },
        ],
        isSuperAdmin: true,
      },
    })

    const onSettled = jest.fn()
    await act(async () => {
      for (const handler of syncHandlers) handler({ onSettled })
    })

    await screen.findByRole('button', { name: 'organizationSwitcher.label: QA Tenant B' })
    expect(emitOrganizationScopeChangedMock).toHaveBeenLastCalledWith({ organizationId: orgB, tenantId: tenantB })
    expect(onSettled).toHaveBeenCalledWith({ ok: true, scope: { organizationId: orgB, tenantId: tenantB } })
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('reports failure through onSettled when syncing the switcher fails', async () => {
    mockSwitcherPayload({
      items: [{ id: organizationId, name: 'Acme Corp', depth: 0, selectable: true, children: [] }],
      selectedId: organizationId,
      canManage: false,
      tenantId,
      tenants: [{ id: tenantId, name: 'Acme Corp', isActive: true }],
      isSuperAdmin: true,
    })

    render(<OrganizationSwitcher />)
    await screen.findByRole('button', { name: 'organizationSwitcher.label: Acme Corp' })

    apiCallMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      result: null,
      response: { text: async () => 'fail', headers: { get: () => null } },
    })

    const onSettled = jest.fn()
    await act(async () => {
      for (const handler of syncHandlers) handler({ onSettled })
    })

    await waitFor(() => expect(onSettled).toHaveBeenCalledWith({ ok: false, scope: null }))
  })

  it('does not reload switcher data when the translator identity changes', async () => {
    mockSwitcherPayload({
      items: [{ id: organizationId, name: 'Acme Corp', depth: 0, selectable: true, children: [] }],
      selectedId: organizationId,
      canManage: false,
      tenantId,
      tenants: [{ id: tenantId, name: 'Acme Corp', isActive: true }],
      isSuperAdmin: true,
    })

    const view = render(<OrganizationSwitcher />)
    await screen.findByRole('button', { name: 'organizationSwitcher.label: Acme Corp' })
    expect(apiCallMock).toHaveBeenCalledTimes(1)

    mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
    view.rerender(<OrganizationSwitcher />)
    await act(async () => {})

    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('aborts an older in-flight load when a newer sync request starts', async () => {
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    apiCallMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))

    render(<OrganizationSwitcher />)
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))

    const onSettled = jest.fn()
    await act(async () => {
      for (const handler of syncHandlers) handler({ onSettled })
    })
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveFirst({
        ok: true,
        status: 200,
        result: {
          items: [{ id: organizationId, name: 'Stale Org', depth: 0, selectable: true, children: [] }],
          selectedId: organizationId,
          canManage: false,
          tenantId,
          tenants: [{ id: tenantId, name: 'Stale Tenant', isActive: true }],
          isSuperAdmin: true,
        },
      })
    })
    expect(screen.queryByRole('button', { name: 'organizationSwitcher.label: Stale Org' })).not.toBeInTheDocument()

    await act(async () => {
      resolveSecond({
        ok: true,
        status: 200,
        result: {
          items: [{ id: '88888888-8888-4888-8888-888888888888', name: 'Fresh Org', depth: 0, selectable: true, children: [] }],
          selectedId: '88888888-8888-4888-8888-888888888888',
          canManage: false,
          tenantId: '99999999-9999-4999-8999-999999999999',
          tenants: [{ id: '99999999-9999-4999-8999-999999999999', name: 'Fresh Tenant', isActive: true }],
          isSuperAdmin: true,
        },
      })
    })

    await screen.findByRole('button', { name: 'organizationSwitcher.label: Fresh Org' })
    expect(onSettled).toHaveBeenCalledWith({
      ok: true,
      scope: { organizationId: '88888888-8888-4888-8888-888888888888', tenantId: '99999999-9999-4999-8999-999999999999' },
    })
  })
})
