/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { DefaultOrganizationScopeService } from '../organizationScopeService'

const ORG_A = '00000000-0000-4000-8000-000000000001'
const ORG_B = '00000000-0000-4000-8000-000000000002'

function makeService(options: {
  grantsByOrganization?: Record<string, string[]>
  resolveEffectiveOrganization?: jest.Mock
  allowedOrganizations?: string[] | null
} = {}) {
  const grantsByOrganization = options.grantsByOrganization ?? {}
  const organizations = [ORG_A, ORG_B]
  const em = {
    find: jest.fn(async (_entity: unknown, filter: { id?: { $in: string[] } }) =>
      organizations
        .filter((id) => !filter.id || filter.id.$in.includes(id))
        .map((id) => ({ id, ancestorIds: [], descendantIds: [] })),
    ),
  }
  const rbac = {
    invalidateUserCache: jest.fn(async () => undefined),
    loadAcl: jest.fn(async () => ({
      isSuperAdmin: false,
      features: ['example.*'],
      organizations: options.allowedOrganizations === undefined ? organizations : options.allowedOrganizations,
    })),
    resolveFeatureOrganizationAccess: jest.fn(async (_subject: string, required: string[]) => ({
      unrestricted: false,
      filterOrganizationIds: (candidates: { id: string }[]) =>
        candidates
          .filter(({ id }) => authorizeFeatures(required, { grantedFeatures: grantsByOrganization[id] ?? [] }))
          .map(({ id }) => id),
    })),
    userHasAllFeatures: jest.fn(async (_subject: string, required: string[], scope: { organizationId: string | null }) =>
      authorizeFeatures(required, {
        grantedFeatures: scope.organizationId ? (grantsByOrganization[scope.organizationId] ?? []) : [],
      }),
    ),
    ...(options.resolveEffectiveOrganization
      ? { resolveEffectiveOrganization: options.resolveEffectiveOrganization }
      : {}),
  }
  const container = createContainer().register({
    em: asValue(em),
    rbacService: asValue(rbac),
  })
  const service = new DefaultOrganizationScopeService(em as never, rbac, container)
  return { service, rbac, container }
}

describe('DefaultOrganizationScopeService.authorizeFeatureRead', () => {
  it('denies immediately when resolveFeatureCheckContext reports outsideScope', async () => {
    const resolveEffectiveOrganization = jest.fn(async () => ({
      organizationId: null,
      allowedOrganizationIds: [ORG_A],
      outsideScope: true,
    }))
    const { service, rbac } = makeService({
      grantsByOrganization: { [ORG_A]: ['example.records.view'] },
      resolveEffectiveOrganization,
    })

    const allowed = await service.authorizeFeatureRead({
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_A, isSuperAdmin: false },
      request: new Request('http://internal.local/api/example/records'),
      requiredFeatures: ['example.records.view'],
    })

    expect(allowed).toBe(false)
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('authorizes via legacyFeatureSets when primary requiredFeatures are not granted', async () => {
    const legacySet = ['legacy.records.view', 'legacy.records.list']
    const { service, rbac } = makeService({
      grantsByOrganization: { [ORG_B]: legacySet },
    })

    const allowed = await service.authorizeFeatureRead({
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
      request: new Request('http://internal.local/api/example/records'),
      requiredFeatures: ['example.records.view'],
      legacyFeatureSets: [legacySet],
    })

    expect(allowed).toBe(true)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['example.records.view'], {
      tenantId: 'tenant-1',
      organizationId: ORG_B,
    })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', legacySet, {
      tenantId: 'tenant-1',
      organizationId: ORG_B,
    })
  })

  it('denies when narrowed organization scope is empty', async () => {
    const { service, rbac } = makeService({ grantsByOrganization: {} })

    const allowed = await service.authorizeFeatureRead({
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
      request: new Request('http://internal.local/api/example/records'),
      requiredFeatures: ['example.records.view'],
    })

    expect(allowed).toBe(false)
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('shares the bound narrowed feature scope across separately bundled module instances', async () => {
    const { service, container } = makeService({
      grantsByOrganization: { [ORG_A]: ['example.records.view'] },
    })
    const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false }
    const request = new Request('http://internal.local/api/example/records')

    const allowed = await service.authorizeFeatureRead({
      auth,
      request,
      requiredFeatures: ['example.records.view'],
    })
    expect(allowed).toBe(true)

    let isolatedResolve: typeof import('../../utils/organizationScope').resolveOrganizationScopeForRequest
    jest.isolateModules(() => {
      isolatedResolve = require('../../utils/organizationScope').resolveOrganizationScopeForRequest
    })
    const scope = await isolatedResolve!({ container, auth, request })
    expect(scope.filterIds).toEqual([ORG_A])
    expect(scope.allowedIds).toEqual([ORG_A])
  })
})

describe('DefaultOrganizationScopeService.resolveAuthorizedOrganizationIdForRequest', () => {
  it('returns the authorized organization selected via cookie', async () => {
    const { service } = makeService({ allowedOrganizations: [ORG_A, ORG_B] })
    const organizationId = await service.resolveAuthorizedOrganizationIdForRequest({
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_A, isSuperAdmin: false },
      request: new Request('http://internal.local/api/currencies/currencies', {
        headers: { cookie: `om_selected_org=${ORG_B}` },
      }),
      allowAllOrganizations: true,
    })

    expect(organizationId).toBe(ORG_B)
  })

  it('throws 403 when organization scope is explicitly empty', async () => {
    const { service } = makeService({ allowedOrganizations: [] })
    await expect(
      service.resolveAuthorizedOrganizationIdForRequest({
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_A, isSuperAdmin: false },
        request: new Request('http://internal.local/api/currencies/currencies'),
        allowAllOrganizations: true,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('throws 422 with a cookie clear header when selected organization is outside scope on GET', async () => {
    const { service } = makeService({ allowedOrganizations: [ORG_A] })
    try {
      await service.resolveAuthorizedOrganizationIdForRequest({
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_A, isSuperAdmin: false },
        request: new Request('http://internal.local/api/currencies/currencies', {
          headers: { cookie: `om_selected_org=${ORG_B}` },
        }),
        allowAllOrganizations: true,
      })
      throw new Error('Expected resolveAuthorizedOrganizationIdForRequest to reject')
    } catch (error) {
      expect(isCrudHttpError(error)).toBe(true)
      if (!isCrudHttpError(error)) throw error
      expect(error.status).toBe(422)
      expect(error.body).toEqual(expect.objectContaining({ code: 'organization_selection_invalid' }))
      expect(error.headers?.['set-cookie']).toContain('om_selected_org=')
    }
  })

  it('preserves superadmin organization and tenant-wide selection when allowAllOrganizations is true', async () => {
    const { service } = makeService({ allowedOrganizations: null })
    await expect(
      service.resolveAuthorizedOrganizationIdForRequest({
        auth: { sub: 'superadmin-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: true },
        request: new Request('http://internal.local/api/currencies/currencies'),
        allowAllOrganizations: true,
      }),
    ).resolves.toBeNull()

    await expect(
      service.resolveAuthorizedOrganizationIdForRequest({
        auth: { sub: 'superadmin-1', tenantId: 'tenant-1', orgId: ORG_B, isSuperAdmin: true },
        request: new Request('http://internal.local/api/currencies/currencies'),
        allowAllOrganizations: true,
      }),
    ).resolves.toBe(ORG_B)
  })
})
