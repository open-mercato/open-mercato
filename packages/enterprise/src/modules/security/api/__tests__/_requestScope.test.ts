/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { resolveSecurityRequestOrganizationScope } from '../_requestScope'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORG_A = '55555555-5555-4555-8555-555555555555'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const ORG_B_CHILD = '77777777-7777-4777-8777-777777777777'
const ORG_C = '88888888-8888-4888-8888-888888888888'
const DEAD_ORG = '99999999-9999-4999-8999-999999999999'

type OrgRow = { id: string; tenant: string; ancestorIds: string[]; descendantIds: string[]; deletedAt: Date | null }

function buildContainer(options: {
  organizations?: OrgRow[]
  aclOrganizations: string[] | null
  isSuperAdmin?: boolean
  featureOrganizations?: Record<string, string[] | null>
  resolveEffectiveOrganization?: jest.Mock
}): AwilixContainer {
  const organizations: OrgRow[] = options.organizations ?? [
    { id: ORG_A, tenant: TENANT_ID, ancestorIds: [], descendantIds: [], deletedAt: null },
    { id: ORG_B, tenant: TENANT_ID, ancestorIds: [], descendantIds: [], deletedAt: null },
    { id: ORG_C, tenant: TENANT_ID, ancestorIds: [], descendantIds: [], deletedAt: null },
  ]
  const em = {
    find: jest.fn(async (entity: unknown, where: { id?: { $in?: string[] }; tenant?: string } = {}) => {
      if (entity !== Organization) return []
      return organizations.filter((org) => {
        if (where.tenant && org.tenant !== where.tenant) return false
        if (where.id?.$in && !where.id.$in.includes(org.id)) return false
        return org.deletedAt === null
      })
    }),
  }
  const rbacService = {
    loadAcl: jest.fn(async () => ({
      isSuperAdmin: options.isSuperAdmin === true,
      features: Object.keys(options.featureOrganizations ?? {}),
      organizations: options.aclOrganizations,
    })),
    resolveFeatureOrganizationAccess: jest.fn(async (_userId: string, required: readonly string[]) => {
      if (options.isSuperAdmin) {
        return {
          unrestricted: true,
          filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((c) => c.id),
        }
      }
      const feature = required[0]
      const grants = options.featureOrganizations ?? {}
      if (!feature || !(feature in grants)) {
        return { unrestricted: false, filterOrganizationIds: () => [] }
      }
      const allowed = grants[feature]
      if (allowed === null) {
        return {
          unrestricted: true,
          filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((c) => c.id),
        }
      }
      return {
        unrestricted: false,
        filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          candidates
            .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].some((id) => allowed.includes(id)))
            .map((candidate) => candidate.id),
      }
    }),
    ...(options.resolveEffectiveOrganization ? { resolveEffectiveOrganization: options.resolveEffectiveOrganization } : {}),
  }
  const deps: Record<string, unknown> = { em, rbacService }
  return {
    hasRegistration: (key: string) => key in deps,
    resolve: (key: string) => {
      if (key in deps) return deps[key]
      throw new Error(`Unexpected dependency: ${key}`)
    },
  } as unknown as AwilixContainer
}

function makeRequest(method: 'GET' | 'POST' | 'PUT' | 'DELETE', selectedOrg?: string): Request {
  return new Request('https://example.test/api/security/enforcement', {
    method,
    ...(selectedOrg !== undefined ? { headers: { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${selectedOrg}` } } : {}),
  })
}

describe('resolveSecurityRequestOrganizationScope (real organizationScope integration)', () => {
  test('mixed-role user (unrestricted companion + org-B-only security): rejects explicit org-A cookie with 403, narrows no-cookie & __all__ to org B, accepts org B', async () => {
    const auth = { sub: 'mixed-1', tenantId: TENANT_ID, orgId: ORG_A }
    const container = buildContainer({
      aclOrganizations: null,
      featureOrganizations: { 'security.admin.manage': [ORG_B] },
    })
    const enforcementOpts = {
      requiredFeatures: ['security.admin.manage'],
      legacyFeatureSets: [['security.portal_mfa.manage']],
      allowImplicitHomeFallbackToFeatureScope: true,
    }

    // Explicit unauthorized org A selection -> 403 Forbidden
    await expect(
      resolveSecurityRequestOrganizationScope(container, auth, makeRequest('POST', ORG_A), enforcementOpts),
    ).rejects.toMatchObject({ status: 403 })

    // No cookie on enforcement -> narrows to feature-approved org B (never home org A)
    const noCookie = await resolveSecurityRequestOrganizationScope(container, auth, makeRequest('DELETE'), enforcementOpts)
    expect(noCookie.organizationId).toBe(ORG_B)
    expect(noCookie.selectedOrganizationId).toBe(ORG_B)
    expect(noCookie.organizationIds).toEqual([ORG_B])
    expect(noCookie.scopedAuth.orgId).toBe(ORG_B)

    // Explicit __all__ -> narrows to feature-approved org B (never unrestricted null)
    const allOrgs = await resolveSecurityRequestOrganizationScope(
      container,
      auth,
      makeRequest('GET', ALL_ORGANIZATIONS_COOKIE_VALUE),
      enforcementOpts,
    )
    expect(allOrgs.organizationId).toBe(ORG_B)
    expect(allOrgs.selectedOrganizationId).toBe(ORG_B)
    expect(allOrgs.organizationIds).toEqual([ORG_B])
    expect(allOrgs.scopedAuth.orgId).toBe(ORG_B)

    // Explicit authorized org B -> org B
    const orgB = await resolveSecurityRequestOrganizationScope(container, auth, makeRequest('POST', ORG_B), enforcementOpts)
    expect(orgB.organizationId).toBe(ORG_B)
    expect(orgB.selectedOrganizationId).toBe(ORG_B)
    expect(orgB.organizationIds).toEqual([ORG_B])
    expect(orgB.scopedAuth.orgId).toBe(ORG_B)

    // Without allowImplicitHomeFallbackToFeatureScope (users routes without dispatcher) -> no cookie rejects with 403
    await expect(
      resolveSecurityRequestOrganizationScope(container, auth, makeRequest('GET'), {
        requiredFeatures: ['security.admin.manage'],
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  test('single-role org-B-only user with home org A: rejects explicit org A with 422 (clears cookie on GET only) and resolves org B on no-cookie/orgB', async () => {
    const auth = { sub: 'cross-1', tenantId: TENANT_ID, orgId: ORG_A }
    const container = buildContainer({
      aclOrganizations: [ORG_B],
      featureOrganizations: { 'security.admin.manage': [ORG_B] },
    })

    await expect(
      resolveSecurityRequestOrganizationScope(container, auth, makeRequest('GET', ORG_A), {
        requiredFeatures: ['security.admin.manage'],
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      headers: expect.objectContaining({ 'set-cookie': expect.stringContaining(`${SELECTED_ORGANIZATION_COOKIE}=;`) }),
    })

    let postError: unknown
    try {
      await resolveSecurityRequestOrganizationScope(container, auth, makeRequest('POST', ORG_A), {
        requiredFeatures: ['security.admin.manage'],
      })
    } catch (err) {
      postError = err
    }
    expect(postError).toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: 'organization_selection_invalid' }),
    })
    expect((postError as { headers?: Record<string, string> }).headers).toBeUndefined()

    const noCookie = await resolveSecurityRequestOrganizationScope(container, auth, makeRequest('GET'), {
      requiredFeatures: ['security.admin.manage'],
    })
    expect(noCookie.organizationId).toBe(ORG_B)
    expect(noCookie.selectedOrganizationId).toBe(ORG_B)
    expect(noCookie.organizationIds).toEqual([ORG_B])
    expect(noCookie.scopedAuth.orgId).toBe(ORG_B)
  })

  test('parent org with descendant child [orgB, orgBChild] and no cookie keeps organizationIds=[orgB, orgBChild] and never falls back to home org A', async () => {
    const auth = { sub: 'parent-1', tenantId: TENANT_ID, orgId: ORG_A }
    const container = buildContainer({
      organizations: [
        { id: ORG_A, tenant: TENANT_ID, ancestorIds: [], descendantIds: [], deletedAt: null },
        { id: ORG_B, tenant: TENANT_ID, ancestorIds: [], descendantIds: [ORG_B_CHILD], deletedAt: null },
        { id: ORG_B_CHILD, tenant: TENANT_ID, ancestorIds: [ORG_B], descendantIds: [], deletedAt: null },
      ],
      aclOrganizations: [ORG_B],
      featureOrganizations: { 'security.admin.manage': [ORG_B] },
    })

    const resolved = await resolveSecurityRequestOrganizationScope(container, auth, makeRequest('GET'), {
      requiredFeatures: ['security.admin.manage'],
    })
    expect(resolved.organizationIds).toEqual([ORG_B, ORG_B_CHILD])
    expect(resolved.selectedOrganizationId).toBeNull()
    expect(resolved.organizationId).toBe(ORG_B)
    expect(resolved.scopedAuth.orgId).toBeNull()
  })

  test('enforces delegated resolveEffectiveOrganization outsideScope (403) and write adjusted (409) while allowing read adjusted', async () => {
    const auth = { sub: 'delegated-1', tenantId: TENANT_ID, orgId: ORG_A }
    const outsideContainer = buildContainer({
      aclOrganizations: null,
      featureOrganizations: { 'security.admin.manage': [ORG_B] },
      resolveEffectiveOrganization: jest.fn(async () => ({
        organizationId: null,
        allowedOrganizationIds: [ORG_B],
        outsideScope: true,
      })),
    })

    await expect(
      resolveSecurityRequestOrganizationScope(outsideContainer, auth, makeRequest('GET', ORG_A), {
        requiredFeatures: ['security.admin.manage'],
      }),
    ).rejects.toMatchObject({
      status: 403,
      body: expect.objectContaining({ code: 'organization_outside_scope' }),
    })

    const adjustedContainer = buildContainer({
      aclOrganizations: null,
      featureOrganizations: { 'security.admin.manage': [ORG_B] },
      resolveEffectiveOrganization: jest.fn(async () => ({
        organizationId: ORG_B,
        allowedOrganizationIds: [ORG_B],
        adjusted: true,
      })),
    })

    await expect(
      resolveSecurityRequestOrganizationScope(adjustedContainer, auth, makeRequest('POST', ORG_A), {
        requiredFeatures: ['security.admin.manage'],
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'organization_selection_adjusted' }),
    })

    const adjustedGet = await resolveSecurityRequestOrganizationScope(adjustedContainer, auth, makeRequest('GET', ORG_A), {
      requiredFeatures: ['security.admin.manage'],
    })
    expect(adjustedGet.organizationId).toBe(ORG_B)
    expect(adjustedGet.selectedOrganizationId).toBe(ORG_B)
  })

  test('superadmin preserves tenant-wide null on no-cookie/__all__, honors valid org B, and rejects stale org cookie with 422', async () => {
    const container = buildContainer({
      aclOrganizations: null,
      isSuperAdmin: true,
    })

    const noCookie = await resolveSecurityRequestOrganizationScope(
      container,
      { sub: 'sa-1', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true },
      makeRequest('GET'),
    )
    expect(noCookie.organizationId).toBeNull()
    expect(noCookie.selectedOrganizationId).toBeNull()
    expect(noCookie.organizationIds).toBeNull()

    const orgB = await resolveSecurityRequestOrganizationScope(
      container,
      { sub: 'sa-1', tenantId: TENANT_ID, orgId: ORG_B, isSuperAdmin: true },
      makeRequest('POST', ORG_B),
    )
    expect(orgB.organizationId).toBe(ORG_B)
    expect(orgB.selectedOrganizationId).toBe(ORG_B)
    expect(orgB.organizationIds).toEqual([ORG_B])

    await expect(
      resolveSecurityRequestOrganizationScope(
        container,
        { sub: 'sa-1', tenantId: TENANT_ID, orgId: DEAD_ORG, isSuperAdmin: true },
        makeRequest('GET', DEAD_ORG),
      ),
    ).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      headers: expect.objectContaining({ 'set-cookie': expect.stringContaining(`${SELECTED_ORGANIZATION_COOKIE}=;`) }),
    })
  })

  test('orgless unrestricted user with malformed cookie gets 422 with cookie clear on GET rather than 403', async () => {
    const auth = { sub: 'orgless-1', tenantId: TENANT_ID, orgId: null }
    const container = buildContainer({
      aclOrganizations: null,
      featureOrganizations: { 'security.admin.manage': null },
    })

    await expect(
      resolveSecurityRequestOrganizationScope(container, auth, makeRequest('GET', 'not-a-uuid'), {
        requiredFeatures: ['security.admin.manage'],
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      headers: expect.objectContaining({ 'set-cookie': expect.stringContaining(`${SELECTED_ORGANIZATION_COOKIE}=;`) }),
    })
  })

  test('reuses dispatcher-bound feature scope without re-querying DB/RBAC or clobbering non-adjusted delegated bindings', async () => {
    const auth = { sub: 'delegated-bound-1', tenantId: TENANT_ID, orgId: ORG_A }
    const resolveEffectiveOrganization = jest.fn(async () => ({
      organizationId: ORG_B,
      allowedOrganizationIds: [ORG_B],
      adjusted: false,
      outsideScope: false,
    }))
    const container = buildContainer({
      aclOrganizations: null,
      // Deliberately empty in resolveFeatureOrganizationAccess to prove the delegated binding is NOT overwritten.
      featureOrganizations: {},
      resolveEffectiveOrganization,
    })
    const em = container.resolve('em') as { find: jest.Mock }
    const rbacService = container.resolve('rbacService') as { resolveFeatureOrganizationAccess: jest.Mock }
    const req = makeRequest('GET', ORG_B)

    // Simulate API dispatcher binding both featureScopeRequestMemo and RouteFeatureContext.
    await resolveFeatureCheckContext({
      container,
      auth,
      request: req,
      requiredFeatures: ['security.admin.manage'],
    })
    bindRouteFeatureContext(req, {
      requireFeatures: ['security.admin.manage'],
      effectiveOrganizationId: ORG_B,
    })

    em.find.mockClear()
    rbacService.resolveFeatureOrganizationAccess.mockClear()
    resolveEffectiveOrganization.mockClear()

    const resolved = await resolveSecurityRequestOrganizationScope(container, auth, req, {
      requiredFeatures: ['security.admin.manage'],
    })
    expect(resolved.organizationId).toBe(ORG_B)
    expect(resolved.selectedOrganizationId).toBe(ORG_B)
    expect(resolved.organizationIds).toEqual([ORG_B])
    expect(em.find).not.toHaveBeenCalled()
    expect(rbacService.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
    expect(resolveEffectiveOrganization).not.toHaveBeenCalled()
  })
})
