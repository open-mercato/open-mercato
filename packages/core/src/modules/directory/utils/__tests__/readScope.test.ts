import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { ReadScopeData } from '@open-mercato/shared/lib/auth/readScope'
import type { FeatureCheckContext, OrganizationScope } from '../organizationScope'
import { resolveFeatureCheckContext } from '../organizationScope'
import { deriveReadScope, resolveReadScope } from '../readScope'

jest.mock('../organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

const TENANT = 'tenant-1'
const ORG_A = '11111111-1111-4111-8111-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '33333333-3333-4333-8333-333333333333'

type ContextInput = {
  allowedIds?: string[] | null
  filterIds?: string[] | null
  selectedId?: string | null
  effectiveOrganizationId?: string | null
}

function buildFeatureContext(input: ContextInput = {}): FeatureCheckContext {
  const allowedIds = input.allowedIds ?? null
  const scope: OrganizationScope = {
    selectedId: input.selectedId ?? null,
    filterIds: input.filterIds === undefined ? allowedIds : input.filterIds,
    allowedIds,
    tenantId: TENANT,
  }
  return {
    organizationId: input.effectiveOrganizationId ?? null,
    scope,
    allowedOrganizationIds: allowedIds,
  }
}

function buildAuth(overrides: Partial<NonNullable<AuthContext>> = {}): NonNullable<AuthContext> {
  return { sub: 'user-1', tenantId: TENANT, orgId: null, ...overrides }
}

const NONE: ReadScopeData = { kind: 'none' }

const tenantScope = (organizations: Extract<ReadScopeData, { kind: 'tenant' }>['organizations']): ReadScopeData => ({
  kind: 'tenant',
  tenantId: TENANT,
  organizations,
})

const allTenantsScope = (organizations: Extract<ReadScopeData, { kind: 'allTenants' }>['organizations']): ReadScopeData => ({
  kind: 'allTenants',
  organizations,
})

type Row = {
  name: string
  auth: AuthContext
  context: ContextInput
  requestedOrganizationId?: string | null
  expectedScope: ReadScopeData
  expectedOrganizationId: string | null
}

const stepOneRows: Row[] = [
  {
    name: 'Step 1: no request, unrestricted caller keeps the default org',
    auth: buildAuth(),
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'Step 1: no request, restricted caller keeps the default org',
    auth: buildAuth(),
    context: { allowedIds: [ORG_A, ORG_B], effectiveOrganizationId: ORG_A },
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'Step 1: empty-string request is treated as absent',
    auth: buildAuth(),
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    requestedOrganizationId: '',
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'Step 1: unrestricted caller switches org',
    auth: buildAuth(),
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    requestedOrganizationId: ORG_B,
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_B] }),
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'Step 1: unrestricted caller with no default org selects one',
    auth: buildAuth(),
    context: { allowedIds: null, effectiveOrganizationId: null },
    requestedOrganizationId: ORG_B,
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_B] }),
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'Step 1: requested org inside visibility is honored',
    auth: buildAuth(),
    context: { allowedIds: [ORG_A, ORG_B], effectiveOrganizationId: ORG_A },
    requestedOrganizationId: ORG_B,
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_B] }),
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'Step 1: requested org outside visibility is ignored without error',
    auth: buildAuth(),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: ORG_A },
    requestedOrganizationId: ORG_B,
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
]

const stepTwoRows: Row[] = [
  {
    name: 'R1: no auth',
    auth: null,
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    expectedScope: NONE,
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R2: null tenant, not superadmin',
    auth: buildAuth({ tenantId: null }),
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    expectedScope: NONE,
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R2: empty-string tenant, not superadmin',
    auth: buildAuth({ tenantId: '' }),
    context: { allowedIds: null, effectiveOrganizationId: null },
    expectedScope: NONE,
    expectedOrganizationId: null,
  },
  {
    name: 'R2: superadmin flag other than true does not count',
    auth: buildAuth({ tenantId: null, isSuperAdmin: 'true' }),
    context: { allowedIds: null, effectiveOrganizationId: null },
    expectedScope: NONE,
    expectedOrganizationId: null,
  },
  {
    name: 'R3a: allowedIds is empty (live guard)',
    auth: buildAuth(),
    context: { allowedIds: [], effectiveOrganizationId: null },
    expectedScope: NONE,
    expectedOrganizationId: null,
  },
  {
    name: 'R3a: allowedIds is empty with a stale effective org (live guard)',
    auth: buildAuth(),
    context: { allowedIds: [], effectiveOrganizationId: ORG_A },
    expectedScope: NONE,
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R3a: allowedIds is empty for a tenant-less superadmin',
    auth: buildAuth({ tenantId: null, isSuperAdmin: true }),
    context: { allowedIds: [], effectiveOrganizationId: null },
    expectedScope: NONE,
    expectedOrganizationId: null,
  },
  {
    name: 'R3b / D2a: unrestricted caller whose home org no longer exists',
    auth: buildAuth({ orgId: ORG_A }),
    context: { allowedIds: null, filterIds: [], effectiveOrganizationId: ORG_A },
    expectedScope: NONE,
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R3b / D2a: dead home org with an honored requested org',
    auth: buildAuth({ orgId: ORG_A }),
    context: { allowedIds: null, filterIds: [], effectiveOrganizationId: ORG_A },
    requestedOrganizationId: ORG_B,
    expectedScope: NONE,
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'R3b / D2b: no home org and a malformed org cookie',
    auth: buildAuth(),
    context: { allowedIds: null, filterIds: [], effectiveOrganizationId: null },
    expectedScope: NONE,
    expectedOrganizationId: null,
  },
  {
    name: 'R3b / D2b: superadmin with no home org and a malformed org cookie',
    auth: buildAuth({ isSuperAdmin: true }),
    context: { allowedIds: null, filterIds: [], effectiveOrganizationId: null },
    requestedOrganizationId: ORG_B,
    expectedScope: NONE,
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'R4a: restricted caller with no effective org reads its visible orgs only (live guard)',
    auth: buildAuth(),
    context: { allowedIds: [ORG_A, ORG_B], effectiveOrganizationId: null },
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A, ORG_B] }),
    expectedOrganizationId: null,
  },
  {
    name: 'R4a: restricted caller with no effective org and an ignored requested org',
    auth: buildAuth(),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: null },
    requestedOrganizationId: ORG_C,
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: null,
  },
  {
    name: 'R4a: restricted tenant superadmin with no effective org never gets all',
    auth: buildAuth({ isSuperAdmin: true }),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: null },
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: null,
  },
  {
    name: 'R4b: effective org outside a narrowed visibility set (live guard)',
    auth: buildAuth({ orgId: ORG_B }),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: ORG_B },
    expectedScope: NONE,
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'R4b: effective org outside narrowed visibility, requested org also outside',
    auth: buildAuth({ orgId: ORG_B }),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: ORG_B },
    requestedOrganizationId: ORG_C,
    expectedScope: NONE,
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'R4b: tenant-less superadmin with effective org outside visibility',
    auth: buildAuth({ tenantId: null, isSuperAdmin: true }),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: ORG_B },
    expectedScope: NONE,
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'R8 after R4b: a requested org inside narrowed visibility replaces the stale effective org',
    auth: buildAuth({ orgId: ORG_B }),
    context: { allowedIds: [ORG_A], effectiveOrganizationId: ORG_B },
    requestedOrganizationId: ORG_A,
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R5: tenant-less superadmin with no org reads all tenants',
    auth: buildAuth({ tenantId: null, isSuperAdmin: true }),
    context: { allowedIds: null, effectiveOrganizationId: null },
    expectedScope: allTenantsScope({ kind: 'all' }),
    expectedOrganizationId: null,
  },
  {
    name: 'R6: tenant-less superadmin with an effective org',
    auth: buildAuth({ tenantId: null, isSuperAdmin: true }),
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    expectedScope: allTenantsScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R6: tenant-less superadmin with an honored requested org',
    auth: buildAuth({ tenantId: null, isSuperAdmin: true }),
    context: { allowedIds: null, effectiveOrganizationId: null },
    requestedOrganizationId: ORG_B,
    expectedScope: allTenantsScope({ kind: 'some', ids: [ORG_B] }),
    expectedOrganizationId: ORG_B,
  },
  {
    name: 'R4a without tenant: restricted tenant-less superadmin never gets all',
    auth: buildAuth({ tenantId: null, isSuperAdmin: true }),
    context: { allowedIds: [ORG_A, ORG_B], effectiveOrganizationId: null },
    expectedScope: allTenantsScope({ kind: 'some', ids: [ORG_A, ORG_B] }),
    expectedOrganizationId: null,
  },
  {
    name: 'R7: unrestricted caller with tenant and no org reads the whole tenant',
    auth: buildAuth(),
    context: { allowedIds: null, effectiveOrganizationId: null },
    expectedScope: tenantScope({ kind: 'all' }),
    expectedOrganizationId: null,
  },
  {
    name: 'R7: superadmin viewing all organizations of a tenant',
    auth: buildAuth({ isSuperAdmin: true }),
    context: { allowedIds: null, effectiveOrganizationId: null },
    expectedScope: tenantScope({ kind: 'all' }),
    expectedOrganizationId: null,
  },
  {
    name: 'R8: tenant caller with an effective org',
    auth: buildAuth({ orgId: ORG_A }),
    context: { allowedIds: null, effectiveOrganizationId: ORG_A },
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_A] }),
    expectedOrganizationId: ORG_A,
  },
  {
    name: 'R8: restricted tenant caller with an effective org inside visibility',
    auth: buildAuth(),
    context: { allowedIds: [ORG_A, ORG_B], effectiveOrganizationId: ORG_B },
    expectedScope: tenantScope({ kind: 'some', ids: [ORG_B] }),
    expectedOrganizationId: ORG_B,
  },
]

describe('deriveReadScope', () => {
  it.each([...stepOneRows, ...stepTwoRows].map((row) => [row.name, row] as const))('%s', (_name, row) => {
    const featureContext = buildFeatureContext(row.context)
    const resolved = deriveReadScope({
      auth: row.auth,
      featureContext,
      requestedOrganizationId: row.requestedOrganizationId,
    })
    expect(resolved.scope).toEqual(row.expectedScope)
    expect(resolved.organizationId).toBe(row.expectedOrganizationId)
    expect(resolved.featureContext).toBe(featureContext)
  })

  it('never grants every organization to a restricted caller', () => {
    const restrictedRows = [...stepOneRows, ...stepTwoRows].filter((row) => Array.isArray(row.context.allowedIds))
    expect(restrictedRows.length).toBeGreaterThan(0)
    for (const row of restrictedRows) {
      const { scope } = deriveReadScope({
        auth: row.auth,
        featureContext: buildFeatureContext(row.context),
        requestedOrganizationId: row.requestedOrganizationId,
      })
      if (scope.kind !== 'none') expect(scope.organizations.kind).toBe('some')
    }
  })
})

describe('resolveReadScope', () => {
  it('resolves the feature-check context once from the request and derives the scope', async () => {
    const featureContext = buildFeatureContext({ allowedIds: [ORG_A, ORG_B], effectiveOrganizationId: ORG_A })
    const resolveMock = jest.mocked(resolveFeatureCheckContext)
    resolveMock.mockResolvedValue(featureContext)
    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    const auth = buildAuth()
    const request = new Request('http://localhost/api/audit_logs/audit-logs/actions')

    const resolved = await resolveReadScope({ container, auth, request, requestedOrganizationId: ORG_B })

    expect(resolveMock).toHaveBeenCalledTimes(1)
    expect(resolveMock).toHaveBeenCalledWith({ container, auth, request })
    expect(resolved).toEqual({
      scope: tenantScope({ kind: 'some', ids: [ORG_B] }),
      organizationId: ORG_B,
      featureContext,
    })
  })
})
