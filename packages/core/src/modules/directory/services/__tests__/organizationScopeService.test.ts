/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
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

  it('narrows resolve() and resolveFresh() when requiredFeatures is provided (#13872)', async () => {
    const { service } = makeService({
      grantsByOrganization: { [ORG_B]: ['example.records.manage'] },
      allowedOrganizations: [ORG_A, ORG_B],
    })
    const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_B, isSuperAdmin: false }

    const resolvedB = await service.resolve({
      auth,
      selectedId: ORG_B,
      requiredFeatures: ['example.records.manage'],
    })
    expect(resolvedB.selectedId).toBe(ORG_B)
    expect(resolvedB.allowedIds).toEqual([ORG_B])
    expect(resolvedB.filterIds).toEqual([ORG_B])

    const resolvedA = await service.resolveFresh({
      auth,
      selectedId: ORG_A,
      requiredFeatures: ['example.records.manage'],
    })
    expect(resolvedA.scope.selectedId).toBeNull()
    expect(resolvedA.scope.selectionRejected).toBe(true)
    expect(resolvedA.scope.filterIds).toEqual([])
    expect(resolvedA.scope.allowedIds).toEqual([ORG_B])
  })

  it('empties filterIds when resolve() rejects a parent selection whose feature is only granted on a child (#13872)', async () => {
    const em = {
      find: jest.fn(async (_entity: unknown, filter: { id?: { $in: string[] } }) => {
        const tree = [
          { id: ORG_A, ancestorIds: [], descendantIds: [ORG_B] },
          { id: ORG_B, ancestorIds: [ORG_A], descendantIds: [] },
        ]
        return filter.id ? tree.filter((org) => filter.id!.$in.includes(org.id)) : tree
      }),
    }
    const rbac = {
      invalidateUserCache: jest.fn(async () => undefined),
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['example.*'],
        organizations: [ORG_A, ORG_B],
      })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (candidates: { id: string }[]) =>
          candidates.filter(({ id }) => id === ORG_B).map(({ id }) => id),
      })),
    }
    const container = createContainer().register({
      em: asValue(em),
      rbacService: asValue(rbac),
    })
    const service = new DefaultOrganizationScopeService(em as never, rbac, container)
    const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_B, isSuperAdmin: false }

    const resolvedParent = await service.resolve({
      auth,
      selectedId: ORG_A,
      requiredFeatures: ['example.records.manage'],
    })
    expect(resolvedParent.selectedId).toBeNull()
    expect(resolvedParent.selectionRejected).toBe(true)
    expect(resolvedParent.filterIds).toEqual([])
    expect(resolvedParent.allowedIds).toEqual([ORG_B])
  })
})
