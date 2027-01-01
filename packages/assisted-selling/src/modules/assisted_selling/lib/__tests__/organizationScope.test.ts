const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  organizationIdsFromAssistedSellingScope,
  resolveAssistedSellingOrganizationIds,
  resolveAssistedSellingSettingsScope,
} from '../organizationScope'
import { resolveCartService } from '../cartAccess'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

function scope(partial: Partial<OrganizationScope>): OrganizationScope {
  return { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_A, ...partial } as OrganizationScope
}

describe('organizationIdsFromAssistedSellingScope', () => {
  it('fails closed on null or unresolved scopes without falling back to raw home orgId', () => {
    expect(organizationIdsFromAssistedSellingScope(null, ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(null, null)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ tenantId: null }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ tenantId: '   ' }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope({ selectedId: null, filterIds: null, allowedIds: null } as unknown as OrganizationScope, ORG_A)).toEqual([])
  })

  it('maps resolved scopes strictly from authorized scope fields', () => {
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: null, allowedIds: null }), ORG_A)).toBeNull()
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [ORG_A, ORG_B, ORG_A] }), null)).toEqual([ORG_A, ORG_B])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [ORG_A, ORG_B], allowedIds: [ORG_B] }), ORG_A)).toEqual([ORG_B])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [ORG_A], allowedIds: [ORG_B] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ selectedId: ORG_B, filterIds: null, allowedIds: [ORG_A, ORG_B] }), ORG_A)).toEqual([ORG_B])
    expect(organizationIdsFromAssistedSellingScope(scope({ selectedId: ORG_A, filterIds: null, allowedIds: [ORG_B] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ selectedId: null, filterIds: null, allowedIds: [ORG_B] }), ORG_A)).toEqual([ORG_B])
  })

  it('preserves empty ACL scope and rejected selections', () => {
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: [ORG_B] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: [ORG_A] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: [] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: null, selectionRejected: true }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: null, allowedIds: [] }), ORG_A)).toEqual([])
  })
})

describe('resolveAssistedSellingOrganizationIds', () => {
  beforeEach(() => {
    mockResolveOrganizationScopeForRequest.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockReportError.mockReset()
  })

  it('answers 503 organization_scope_unavailable and never falls back to the home organization', async () => {
    mockResolveOrganizationScopeForRequest.mockRejectedValueOnce(new Error('db down'))
    const error = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 503, body: { code: 'organization_scope_unavailable' } })
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  it('uses the authorized organization of a resolved scope without falling back to auth.orgId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B] }))
    await expect(
      resolveAssistedSellingOrganizationIds({ container: {} as never, auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never }),
    ).resolves.toEqual([ORG_B])

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: null, filterIds: null, allowedIds: [ORG_B] }))
    await expect(
      resolveAssistedSellingOrganizationIds({ container: {} as never, auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never }),
    ).resolves.toEqual([ORG_B])
  })

  it('intersects filterIds with allowedIds so unauthorized home org never leaks', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: ORG_B, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_B] }))
    await expect(
      resolveAssistedSellingOrganizationIds({ container: {} as never, auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never }),
    ).resolves.toEqual([ORG_B])
  })

  it('fails closed with 422 organization_selection_invalid and expires om_selected_org only on GET/HEAD', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], selectionRejected: true }))
    const getError = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
      request: new Request('http://localhost/api/assisted_selling/threads', { method: 'GET' }),
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(getError)).toBe(true)
    expect(getError).toMatchObject({
      status: 422,
      body: { code: 'organization_selection_invalid' },
      headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' },
    })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], selectionRejected: true }))
    const postError = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
      request: new Request('http://localhost/api/assisted_selling/threads', { method: 'POST' }),
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(postError)).toBe(true)
    expect(postError).toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
    expect((postError as { headers?: unknown }).headers).toBeUndefined()
  })

  it('fails closed with 403 when selectionRejected is caused by feature scope or empty allowedIds', async () => {
    const rejectedScope = scope({ selectedId: null, filterIds: [], allowedIds: [ORG_B], selectionRejected: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(rejectedScope)
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    const featureError = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
      request: new Request('http://localhost/api/assisted_selling/threads', { method: 'GET' }),
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(featureError)).toBe(true)
    expect(featureError).toMatchObject({ status: 403, body: { code: 'forbidden' } })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: null, filterIds: [], allowedIds: [], selectionRejected: true }))
    const emptyAllowedError = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
      request: new Request('http://localhost/api/assisted_selling/threads', { method: 'GET' }),
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(emptyAllowedError)).toBe(true)
    expect(emptyAllowedError).toMatchObject({ status: 403, body: { code: 'forbidden' } })
  })

  it.each([
    ['null scope', null],
    ['unresolved tenantId', scope({ tenantId: null })],
    ['cross-tenant scope for non-superadmin', scope({ tenantId: TENANT_B, allowedIds: [ORG_B], filterIds: [ORG_B] })],
    ['explicitly empty allowedIds', scope({ allowedIds: [], filterIds: [ORG_B] })],
    ['explicitly empty filterIds', scope({ allowedIds: [ORG_B], filterIds: [] })],
    ['disjoint filterIds and allowedIds', scope({ allowedIds: [ORG_B], filterIds: [ORG_A] })],
  ])('fails closed with 403 for %s', async (_label, resolved) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(resolved as never)
    const error = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 403, body: { code: 'forbidden' } })
  })
})

describe('resolveAssistedSellingSettingsScope', () => {
  beforeEach(() => {
    mockResolveOrganizationScopeForRequest.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockReportError.mockReset()
  })

  it('returns unrestricted allowedOrganizationIds for unrestricted scopes and authorized allowedIds for scoped callers', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null }))
    await expect(
      resolveAssistedSellingSettingsScope({ container: {} as never, auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never }),
    ).resolves.toMatchObject({ allowedOrganizationIds: null })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }))
    await expect(
      resolveAssistedSellingSettingsScope({ container: {} as never, auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never }),
    ).resolves.toMatchObject({ allowedOrganizationIds: [ORG_B] })
  })

  it('fails closed with 422 on rejected selection and expires cookie on GET only', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], selectionRejected: true }))
    const getError = await resolveAssistedSellingSettingsScope({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
      request: new Request('http://localhost/api/assisted_selling/settings/store-1', { method: 'GET' }),
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(getError)).toBe(true)
    expect(getError).toMatchObject({
      status: 422,
      body: { code: 'organization_selection_invalid' },
      headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' },
    })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], selectionRejected: true }))
    const putError = await resolveAssistedSellingSettingsScope({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
      request: new Request('http://localhost/api/assisted_selling/settings/store-1', { method: 'PUT' }),
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(putError)).toBe(true)
    expect(putError).toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
    expect((putError as { headers?: unknown }).headers).toBeUndefined()
  })

  it.each([
    ['null scope', null],
    ['unresolved tenantId', scope({ tenantId: null })],
    ['missing tenantId on unrestricted scope', { selectedId: null, filterIds: null, allowedIds: null }],
    ['selectedId outside allowedIds', scope({ selectedId: ORG_A, filterIds: null, allowedIds: [ORG_B] })],
    ['empty allowedIds', scope({ allowedIds: [], filterIds: [] })],
    ['empty filterIds', scope({ allowedIds: [ORG_B], filterIds: [] })],
    ['disjoint filterIds and allowedIds', scope({ allowedIds: [ORG_B], filterIds: [ORG_A] })],
  ])('fails closed with 403 for %s without falling back to auth.orgId', async (_label, resolved) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(resolved as never)
    const error = await resolveAssistedSellingSettingsScope({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A } as never,
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 403, body: { code: 'forbidden' } })
  })
})

describe('resolveCartService', () => {
  it('returns null when cartService is not registered', () => {
    const error = Object.assign(new Error("Could not resolve 'cartService'."), { name: 'AwilixResolutionError' })
    expect(resolveCartService({ resolve: () => { throw error } })).toBeNull()
  })

  it('returns the registered service', () => {
    const service = { getForOrganizations: jest.fn() }
    expect(resolveCartService({ resolve: () => service })).toBe(service)
  })
})
