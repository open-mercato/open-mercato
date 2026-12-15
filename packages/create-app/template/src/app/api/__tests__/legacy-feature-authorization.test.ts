import { NextRequest } from 'next/server'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { checkAuthorization } from '../[...slug]/route'

jest.mock('@/bootstrap-api', () => ({ bootstrap: jest.fn() }))
jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({ apiRouteFacades: [] }), { virtual: true })
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (_key: string, fallback: string) => fallback }),
}))

const tenantId = 'c665d4bf-6bdd-4a40-8bf2-a5c55ef22186'
const organizationA = '00000000-0000-4000-8000-000000000001'
const organizationB = '00000000-0000-4000-8000-000000000002'
const organizationC = '00000000-0000-4000-8000-000000000003'
const requireFeatures = ['customers.interactions.view']
const legacyFeatures = ['customers.view']
const metadata = { requireAuth: true, requireFeatures, legacyRequireFeatures: [legacyFeatures] }

async function authorize(
  grantsByOrg: Record<string, string[]>,
  homeOrganization: string,
  selectedOrganization: string = ALL_ORGANIZATIONS_COOKIE_VALUE,
) {
  const grantsAllow = (id: string, required: readonly string[]) =>
    authorizeFeatures(required, { grantedFeatures: grantsByOrg[id] ?? [] })
  const rbac = {
    loadAcl: async () => ({ features: [], organizations: null, isSuperAdmin: false }),
    resolveFeatureOrganizationAccess: async (_user: string, required: readonly string[]) => ({
      unrestricted: false,
      filterOrganizationIds: (candidates: { id: string }[]) =>
        candidates.filter(({ id }) => grantsAllow(id, required)).map(({ id }) => id),
    }),
    userHasAllFeatures: jest.fn(async (_user: string, required: string[], scope: { tenantId: string; organizationId: string }) =>
      scope.tenantId === tenantId && grantsAllow(scope.organizationId, required)),
  }
  const organizations = [organizationA, organizationB, organizationC].map((id) => ({ id, ancestorIds: [], descendantIds: [] }))
  const em = { find: async () => organizations }
  const container = {
    resolve: (name: string) => name === 'em' ? em : rbac,
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>
  const request = new NextRequest('http://localhost/api/customers/todos', {
    headers: { cookie: `om_selected_org=${selectedOrganization}` },
  })
  const auth = { sub: 'reader', tenantId, orgId: homeOrganization }
  const response = await checkAuthorization(metadata, auth, request, async () => container)
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  return { response, scope, rbac }
}

describe('scoped legacy route grants', () => {
  const previousModules = tryGetModules() ?? []
  beforeAll(() => registerModules([{ id: 'customers' }]))
  afterAll(() => registerModules(previousModules))

  it('accepts the primary grant and binds the union of approved organizations to the handler request', async () => {
    const { response, scope, rbac } = await authorize({
      [organizationA]: requireFeatures,
      [organizationB]: legacyFeatures,
    }, organizationA)
    expect(response).toBeNull()
    expect(rbac.userHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(scope.filterIds).toEqual([organizationA, organizationB])
    expect(scope.allowedIds).toEqual([organizationA, organizationB])
  })

  it('admits a legacy-only reader and limits the handler to the organization holding the grant', async () => {
    const { response, scope } = await authorize({ [organizationB]: legacyFeatures }, organizationB)
    expect(response).toBeNull()
    expect(scope.filterIds).toEqual([organizationB])
    expect(scope.allowedIds).toEqual([organizationB])
  })

  it('denies a selected sibling organization and reports only the primary features', async () => {
    const { response, rbac } = await authorize({ [organizationB]: legacyFeatures }, organizationB, organizationA)
    expect(response?.status).toBe(403)
    await expect(response?.json()).resolves.toEqual({ error: 'Forbidden', requiredFeatures: requireFeatures })
    expect(rbac.userHasAllFeatures.mock.calls.map(([, required, scope]) => [required, scope])).toEqual([
      [requireFeatures, { tenantId, organizationId: organizationA }],
      [legacyFeatures, { tenantId, organizationId: organizationA }],
    ])
  })

  it('denies an empty union before checking either grant', async () => {
    const { response, scope, rbac } = await authorize({}, organizationA)
    expect(response?.status).toBe(403)
    expect(scope.filterIds).toEqual([])
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('keeps the home organization as the authorization context when only sibling organizations hold a grant', async () => {
    const { response, scope } = await authorize({
      [organizationB]: legacyFeatures,
      [organizationC]: requireFeatures,
    }, organizationA)
    expect(response?.status).toBe(403)
    expect(scope.filterIds).toEqual([organizationB, organizationC])
  })
})
