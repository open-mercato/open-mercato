/** @jest-environment node */
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'

const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => mockResolveAuthorizedOrganizationIdForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { mapExampleScopeError, resolveExampleRequestScope } from '../_orgScope'

const TENANT_A = '00000000-0000-4000-8000-00000000000a'
const TENANT_B = '00000000-0000-4000-8000-00000000000b'
const ORG_A = '00000000-0000-4000-8000-0000000000a1'
const ORG_B = '00000000-0000-4000-8000-0000000000b1'
const USER_A = '00000000-0000-4000-8000-0000000000c1'
const fakeContainer = {} as AppContainer

describe('example API _orgScope helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  })

  it('resolves the authorized selected organization rather than home auth.orgId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
    })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(ORG_B)

    const result = await resolveExampleRequestScope({
      container: fakeContainer,
      auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
      request: new Request('http://localhost/api/example/todos/summary'),
    })

    expect(result).toEqual({
      tenantId: TENANT_A,
      organizationId: ORG_B,
      organizationIds: [ORG_B],
      scope: {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
      },
    })
  })

  it('fails closed with 422 and clears om_selected_org cookie on rejected GET selection', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    let caught: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/example/tags', { method: 'GET' }),
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(CrudHttpError)
    const response = await mapExampleScopeError(caught)
    expect(response?.status).toBe(422)
    expect(response?.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    await expect(response?.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('fails closed with 422 without clearing cookie on rejected POST selection', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    let caught: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/example/todos/bulk-complete', { method: 'POST' }),
      })
    } catch (error) {
      caught = error
    }

    const response = await mapExampleScopeError(caught)
    expect(response?.status).toBe(422)
    expect(response?.headers.get('set-cookie')).toBeNull()
    await expect(response?.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('fails closed with 403 without clearing cookie when selection is rejected only by feature scope', async () => {
    const scope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    }
    mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

    let caught: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/example/tags', { method: 'GET' }),
      })
    } catch (error) {
      caught = error
    }

    const response = await mapExampleScopeError(caught)
    expect(response?.status).toBe(403)
    expect(response?.headers.get('set-cookie')).toBeNull()
  })

  it.each([
    ['empty allowedIds', { selectedId: null, filterIds: null, allowedIds: [], tenantId: TENANT_A }],
    ['empty filterIds', { selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_A }],
    ['mismatched tenant', { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_B }],
  ])('fails closed with 403 for %s', async (_label, scope) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)

    let caught: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/example/todos/summary'),
      })
    } catch (error) {
      caught = error
    }

    const response = await mapExampleScopeError(caught)
    expect(response?.status).toBe(403)
  })

  it('rejects a stale organization selection cookie for superadmin too', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    let caught: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true, roles: ['superadmin'] },
        request: new Request('http://localhost/api/example/organizations?ids=1', { method: 'GET' }),
        allowAllOrganizations: true,
      })
    } catch (error) {
      caught = error
    }

    const response = await mapExampleScopeError(caught)
    expect(response?.status).toBe(422)
    expect(response?.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
  })

  it('uses scope.selectedId for superadmin when a concrete organization is selected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const result = await resolveExampleRequestScope({
      container: fakeContainer,
      auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true, roles: ['superadmin'] },
      request: new Request('http://localhost/api/example/todos/summary'),
    })

    expect(result.organizationId).toBe(ORG_B)
    expect(mockResolveAuthorizedOrganizationIdForRequest).not.toHaveBeenCalled()
  })

  it('returns null organizationId for superadmin switched to a foreign tenant without an org selection', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_B,
    })

    const result = await resolveExampleRequestScope({
      container: fakeContainer,
      auth: {
        sub: USER_A,
        tenantId: TENANT_B,
        actorTenantId: TENANT_A,
        orgId: ORG_A,
        isSuperAdmin: true,
        roles: ['superadmin'],
      },
      request: new Request('http://localhost/api/example/todos/summary'),
    })

    expect(result.tenantId).toBe(TENANT_B)
    expect(result.organizationId).toBeNull()
    expect(mockResolveAuthorizedOrganizationIdForRequest).not.toHaveBeenCalled()
  })

  it('returns null organizationId for superadmin switched to a foreign tenant even when actorTenantId is omitted', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_B,
    })

    const result = await resolveExampleRequestScope({
      container: fakeContainer,
      auth: {
        sub: USER_A,
        tenantId: TENANT_A,
        orgId: ORG_A,
        isSuperAdmin: true,
        roles: ['superadmin'],
      },
      request: new Request('http://localhost/api/example/todos/summary'),
    })

    expect(result.tenantId).toBe(TENANT_B)
    expect(result.organizationId).toBeNull()
    expect(mockResolveAuthorizedOrganizationIdForRequest).not.toHaveBeenCalled()
  })

  it('fails closed with 403 if authorized organization id falls outside scope.allowedIds or scope.filterIds', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
    })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(ORG_A)

    let caughtAllowed: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/example/todos/summary'),
      })
    } catch (error) {
      caughtAllowed = error
    }

    expect((await mapExampleScopeError(caughtAllowed))?.status).toBe(403)

    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_A, ORG_B],
      tenantId: TENANT_A,
    })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(ORG_A)

    let caughtFilter: unknown
    try {
      await resolveExampleRequestScope({
        container: fakeContainer,
        auth: { sub: USER_A, tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/example/todos/summary'),
      })
    } catch (error) {
      caughtFilter = error
    }

    expect((await mapExampleScopeError(caughtFilter))?.status).toBe(403)
  })
})
