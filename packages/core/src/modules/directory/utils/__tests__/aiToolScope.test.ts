import type { AwilixContainer } from 'awilix'
import { isInAiToolScope, resolveAiToolScope } from '../aiToolScope'

const TENANT = 'tenant-1'
const ORG_A = '10000000-0000-4000-8000-000000000001'
const ORG_B = '10000000-0000-4000-8000-000000000002'

function makeContext(organizations: string[] | null, organizationId: string | null = null, features = ['catalog.products.view']) {
  const rbac = {
    loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features, organizations }),
    resolveFeatureOrganizationAccess: jest.fn().mockResolvedValue({ unrestricted: true }),
  }
  const em = {
    find: jest.fn(async (_entity: unknown, where: { id?: { $in: string[] } }) =>
      [ORG_A, ORG_B].filter((id) => where.id?.$in.includes(id) ?? true).map((id) => ({ id, descendantIds: [] })),
    ),
  }
  const container = {
    resolve: (name: string) => ({ em, rbacService: rbac })[name as 'em' | 'rbacService'],
  } as unknown as AwilixContainer
  return { ctx: { container, tenantId: TENANT, organizationId, userId: 'user-1' }, rbac }
}

it('constrains an all-organizations request to the caller organization allowlist', async () => {
  const { ctx } = makeContext([ORG_A])
  const scope = await resolveAiToolScope(ctx)
  expect(scope).toMatchObject({
    organizationIds: [ORG_A],
    organizationId: null,
    denyAll: false,
    where: { tenantId: TENANT, organizationId: { $in: [ORG_A] } },
  })
  expect(isInAiToolScope({ tenantId: TENANT, organizationId: ORG_A }, scope)).toBe(true)
  expect(isInAiToolScope({ tenantId: TENANT, organizationId: ORG_B }, scope)).toBe(false)
  expect(isInAiToolScope({ tenantId: 'another-tenant', organizationId: ORG_A }, scope)).toBe(false)
})

it('preserves a valid selection and rejects a selection outside the allowlist', async () => {
  const { ctx } = makeContext([ORG_A], ORG_A)
  await expect(resolveAiToolScope(ctx)).resolves.toMatchObject({ organizationId: ORG_A, organizationIds: [ORG_A], denyAll: false })
  await expect(resolveAiToolScope({ ...ctx, organizationId: ORG_B })).resolves.toMatchObject({ denyAll: true })
})

it('preserves tenant-wide grants without an organization selection', async () => {
  const { ctx } = makeContext(null)
  const scope = await resolveAiToolScope(ctx)
  expect(scope.where).toEqual({ tenantId: TENANT })
  expect(scope.organizationIds).toBeUndefined()
  expect(isInAiToolScope({ tenantId: TENANT, organizationId: ORG_B }, scope)).toBe(true)
})

it('intersects a tenant-wide organization grant with the organizations that grant the tool feature', async () => {
  const { ctx, rbac } = makeContext(null)
  rbac.resolveFeatureOrganizationAccess.mockResolvedValue({
    unrestricted: false,
    filterOrganizationIds: () => [ORG_A],
  })
  const requiredFeatures = ['catalog.products.view']
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures } })
  expect(rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', requiredFeatures, { tenantId: TENANT })
  expect(scope.where).toEqual({ tenantId: TENANT, organizationId: { $in: [ORG_A] } })
})

it('fails closed for an empty allowlist, a missing principal or a principal without grants', async () => {
  const { ctx } = makeContext([])
  const { ctx: noGrants } = makeContext(null, null, [])
  for (const context of [ctx, { ...ctx, userId: null }, noGrants]) {
    await expect(resolveAiToolScope(context)).resolves.toMatchObject({
      where: { tenantId: TENANT, organizationId: { $in: [] } },
      denyAll: true,
    })
  }
})

it('resolves API key grants as the key principal', async () => {
  const { ctx, rbac } = makeContext([ORG_A])
  await resolveAiToolScope({ ...ctx, apiKeyId: 'key-1' })
  expect(rbac.loadAcl).toHaveBeenCalledWith('api_key:key-1', { tenantId: TENANT, organizationId: null })
})

it('denies a selected organization when the required tool feature is only granted in another organization (#13872)', async () => {
  const { ctx, rbac } = makeContext([ORG_A, ORG_B], ORG_A)
  rbac.resolveFeatureOrganizationAccess.mockResolvedValue({
    unrestricted: false,
    filterOrganizationIds: (candidates: Array<{ id: string }>) =>
      candidates.filter((c) => c.id === ORG_B).map((c) => c.id),
  })
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures: ['catalog.products.view'] } })
  expect(scope.denyAll).toBe(true)
  expect(scope.organizationIds).toEqual([])
})

it('denies a selected parent organization when the required tool feature is only granted on its child (#13872)', async () => {
  const rbac = {
    loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features: ['catalog.products.view'], organizations: null }),
    resolveFeatureOrganizationAccess: jest.fn().mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (candidates: Array<{ id: string }>) =>
        candidates.filter((c) => c.id === ORG_B).map((c) => c.id),
    }),
  }
  const em = {
    find: jest.fn(async () => [
      { id: ORG_A, descendantIds: [ORG_B], ancestorIds: [] },
      { id: ORG_B, descendantIds: [], ancestorIds: [ORG_A] },
    ]),
  }
  const container = {
    resolve: (name: string) => ({ em, rbacService: rbac })[name as 'em' | 'rbacService'],
  } as unknown as AwilixContainer
  const scope = await resolveAiToolScope({
    container,
    tenantId: TENANT,
    organizationId: ORG_A,
    userId: 'user-1',
    tool: { requiredFeatures: ['catalog.products.view'] },
  })
  expect(scope.denyAll).toBe(true)
  expect(scope.organizationId).toBeNull()
  expect(scope.organizationIds).toEqual([])
})
