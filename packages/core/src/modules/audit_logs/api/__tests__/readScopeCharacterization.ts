import type { ReadScopeData } from '@open-mercato/shared/lib/auth/readScope'

/**
 * Characterization table for the read scope of the three audit-log list routes
 * (`actions`, `actions/export`, `access`), written against the route code before it moved
 * to `resolveReadScope` (spec `2026-11-23-fail-closed-service-read-scope.md`, Phase 3.1).
 *
 * Every case is a caller state from the spec's resolver tables. The expected read is the
 * tenant and organization predicate the route hands to the log service. A case whose
 * outcome changes with the migration carries a before/after pair; `ROUTES_USE_READ_SCOPE`
 * selects which side the route tests assert.
 */
export const ROUTES_USE_READ_SCOPE = true

export const TENANT = '11111111-1111-4111-8111-111111111111'
export const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
export const ORG_DEAD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
export const VIEWER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

export type ReadPredicate =
  | { kind: 'none' }
  | { kind: 'read'; tenantId: string | null; organizationIds: 'all' | string[] }

export type RouteExpectation = {
  status: 200 | 400 | 401 | 403
  read?: ReadPredicate
}

export type RouteOutcome = RouteExpectation | { before: RouteExpectation; after: RouteExpectation }

export type CharacterizationFeatureContext = {
  organizationId: string | null
  scope: {
    selectedId: string | null
    filterIds: string[] | null
    allowedIds: string[] | null
    tenantId: string | null
  }
  allowedOrganizationIds: string[] | null
}

export type ReadScopeCase = {
  rule: string
  auth: Record<string, unknown> | null
  featureContext: CharacterizationFeatureContext
  requestedOrganizationId?: string
  effectiveOrganizationId?: string | null
  actionRoutes?: RouteOutcome
  accessSelf: RouteOutcome
  accessAllActors?: RouteOutcome
}

export function tenantAuth(orgId: string | null): Record<string, unknown> {
  return { sub: VIEWER, tenantId: TENANT, orgId, roles: [], isSuperAdmin: false }
}

export const tenantlessSuperAdminAuth: Record<string, unknown> = {
  sub: VIEWER,
  tenantId: null,
  orgId: null,
  roles: [],
  isSuperAdmin: true,
}

export function featureContext(input: {
  organizationId: string | null
  allowedIds: string[] | null
  filterIds?: string[] | null
  selectedId?: string | null
  tenantId?: string | null
}): CharacterizationFeatureContext {
  return {
    organizationId: input.organizationId,
    scope: {
      selectedId: input.selectedId ?? null,
      filterIds: input.filterIds === undefined ? input.allowedIds : input.filterIds,
      allowedIds: input.allowedIds,
      tenantId: input.tenantId === undefined ? TENANT : input.tenantId,
    },
    allowedOrganizationIds: input.allowedIds,
  }
}

const NONE: ReadPredicate = { kind: 'none' }

function read(tenantId: string | null, organizationIds: 'all' | string[]): ReadPredicate {
  return { kind: 'read', tenantId, organizationIds }
}

function ok(predicate: ReadPredicate): RouteExpectation {
  return { status: 200, read: predicate }
}

function same(predicate: ReadPredicate): Pick<ReadScopeCase, 'actionRoutes' | 'accessSelf' | 'accessAllActors'> {
  return { actionRoutes: ok(predicate), accessSelf: ok(predicate), accessAllActors: ok(predicate) }
}

const FORBIDDEN: RouteExpectation = { status: 403, read: NONE }

export const READ_SCOPE_CASES: ReadScopeCase[] = [
  {
    rule: 'Step 1 / R8: no requested organization reads the default organization',
    auth: tenantAuth(ORG_A),
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: null, filterIds: null }),
    effectiveOrganizationId: ORG_A,
    ...same(read(TENANT, [ORG_A])),
  },
  {
    rule: 'Step 1 / R8: an unrestricted caller switches organization',
    auth: tenantAuth(ORG_A),
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: null, filterIds: null }),
    requestedOrganizationId: ORG_B,
    effectiveOrganizationId: ORG_B,
    ...same(read(TENANT, [ORG_B])),
  },
  {
    rule: 'Step 1 / R8: an unrestricted caller without a default organization requests one',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: null }),
    requestedOrganizationId: ORG_B,
    effectiveOrganizationId: ORG_B,
    ...same(read(TENANT, [ORG_B])),
  },
  {
    rule: 'an honored organization ID with surrounding whitespace returns a validation error',
    auth: tenantAuth(ORG_A),
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: null, filterIds: null }),
    requestedOrganizationId: ` ${ORG_B} `,
    effectiveOrganizationId: ` ${ORG_B} `,
    actionRoutes: { status: 400, read: NONE },
    accessSelf: { status: 400, read: NONE },
    accessAllActors: { status: 400, read: NONE },
  },
  {
    rule: 'Step 1 / R8: a requested organization inside the visibility set is honored',
    auth: tenantAuth(ORG_A),
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: [ORG_A, ORG_B] }),
    requestedOrganizationId: ORG_B,
    effectiveOrganizationId: ORG_B,
    ...same(read(TENANT, [ORG_B])),
  },
  {
    rule: 'Step 1 / R8: a requested organization outside the visibility set is ignored',
    auth: tenantAuth(ORG_A),
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: [ORG_A] }),
    requestedOrganizationId: ORG_B,
    effectiveOrganizationId: ORG_A,
    ...same(read(TENANT, [ORG_A])),
  },
  {
    rule: 'R7: tenant caller with unrestricted visibility and no organization reads the tenant',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: null }),
    effectiveOrganizationId: null,
    ...same(read(TENANT, 'all')),
  },
  {
    rule: 'R5: tenant-less superadmin with no organization reads every tenant',
    auth: tenantlessSuperAdminAuth,
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: null, tenantId: null }),
    effectiveOrganizationId: null,
    ...same(read(null, 'all')),
  },
  {
    rule: 'R6: tenant-less superadmin with a selected organization reads it without a tenant predicate',
    auth: tenantlessSuperAdminAuth,
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: null, filterIds: [ORG_A], selectedId: ORG_A, tenantId: null }),
    effectiveOrganizationId: ORG_A,
    ...same(read(null, [ORG_A])),
  },
  {
    rule: 'R6: tenant-less superadmin requesting an organization reads it without a tenant predicate',
    auth: tenantlessSuperAdminAuth,
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: null, tenantId: null }),
    requestedOrganizationId: ORG_B,
    effectiveOrganizationId: ORG_B,
    ...same(read(null, [ORG_B])),
  },
  {
    rule: 'R1: no auth',
    auth: null,
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: null }),
    actionRoutes: { status: 401, read: NONE },
    accessSelf: { status: 401, read: NONE },
    accessAllActors: { status: 401, read: NONE },
  },
  {
    rule: 'R1 (route only): an auth context without a canonical subject',
    auth: { sub: 'api_key:not-a-key', tenantId: TENANT, orgId: ORG_A, roles: [], isApiKey: true, isSuperAdmin: false },
    featureContext: featureContext({ organizationId: ORG_A, allowedIds: null, filterIds: null }),
    effectiveOrganizationId: ORG_A,
    actionRoutes: { status: 401, read: NONE },
    accessSelf: { status: 400, read: read(TENANT, [ORG_A]) },
    accessAllActors: ok(read(TENANT, [ORG_A])),
  },
  {
    rule: 'R2: tenant-less caller that is not a superadmin',
    auth: { sub: VIEWER, tenantId: null, orgId: null, roles: [], isSuperAdmin: false },
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: null, tenantId: null }),
    actionRoutes: FORBIDDEN,
    accessSelf: FORBIDDEN,
    accessAllActors: FORBIDDEN,
  },
  {
    rule: 'R3a (in-process only): restricted caller that can see no organization',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: [] }),
    effectiveOrganizationId: null,
    actionRoutes: FORBIDDEN,
    accessSelf: { before: ok(read(TENANT, 'all')), after: ok(NONE) },
    accessAllActors: ok(NONE),
  },
  {
    rule: 'R3b / D2a: unrestricted caller whose home organization no longer exists',
    auth: tenantAuth(ORG_DEAD),
    featureContext: featureContext({ organizationId: ORG_DEAD, allowedIds: null, filterIds: [] }),
    effectiveOrganizationId: ORG_DEAD,
    actionRoutes: FORBIDDEN,
    accessSelf: { before: ok(read(TENANT, [ORG_DEAD])), after: ok(NONE) },
    accessAllActors: { before: ok(read(TENANT, [ORG_DEAD])), after: ok(NONE) },
  },
  {
    rule: 'R3b / D2a: dead home organization plus ?organizationId= of a live organization',
    auth: tenantAuth(ORG_DEAD),
    featureContext: featureContext({ organizationId: ORG_DEAD, allowedIds: null, filterIds: [] }),
    requestedOrganizationId: ORG_A,
    effectiveOrganizationId: ORG_A,
    actionRoutes: FORBIDDEN,
    accessSelf: { before: ok(read(TENANT, [ORG_A])), after: ok(NONE) },
    accessAllActors: { before: ok(read(TENANT, [ORG_A])), after: ok(NONE) },
  },
  {
    rule: 'R3b / D2b: unrestricted caller with no home organization and a malformed organization cookie',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: [] }),
    effectiveOrganizationId: null,
    actionRoutes: FORBIDDEN,
    accessSelf: { before: ok(read(TENANT, 'all')), after: ok(NONE) },
    accessAllActors: { before: ok(read(TENANT, 'all')), after: ok(NONE) },
  },
  {
    rule: 'R3b / D2b: no home organization, malformed cookie, plus ?organizationId=',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: null, filterIds: [] }),
    requestedOrganizationId: ORG_A,
    effectiveOrganizationId: ORG_A,
    actionRoutes: FORBIDDEN,
    accessSelf: { before: ok(read(TENANT, [ORG_A])), after: ok(NONE) },
    accessAllActors: { before: ok(read(TENANT, [ORG_A])), after: ok(NONE) },
  },
  {
    rule: 'R4a (in-process only): restricted caller without an effective organization',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: [ORG_A] }),
    effectiveOrganizationId: null,
    actionRoutes: { before: ok(read(TENANT, 'all')), after: ok(read(TENANT, [ORG_A])) },
    accessSelf: { before: ok(read(TENANT, 'all')), after: ok(read(TENANT, [ORG_A])) },
    accessAllActors: ok(read(TENANT, [ORG_A])),
  },
  {
    rule: 'R4a (in-process only): restricted caller with several visible organizations and no effective one',
    auth: tenantAuth(null),
    featureContext: featureContext({ organizationId: null, allowedIds: [ORG_A, ORG_B] }),
    effectiveOrganizationId: null,
    accessSelf: { before: ok(read(TENANT, 'all')), after: ok(read(TENANT, [ORG_A, ORG_B])) },
    accessAllActors: ok(read(TENANT, [ORG_A, ORG_B])),
  },
  {
    rule: 'R4a (in-process only): tenant-less superadmin with an organization-restricted grant',
    auth: tenantlessSuperAdminAuth,
    featureContext: featureContext({ organizationId: null, allowedIds: [ORG_A], tenantId: null }),
    effectiveOrganizationId: null,
    actionRoutes: { before: ok(read(null, 'all')), after: ok(read(null, [ORG_A])) },
    accessSelf: { before: ok(read(null, 'all')), after: ok(read(null, [ORG_A])) },
    accessAllActors: ok(read(null, [ORG_A])),
  },
  {
    rule: 'R4b (in-process only): effective organization outside a narrowed visibility set',
    auth: tenantAuth(ORG_B),
    featureContext: featureContext({ organizationId: ORG_B, allowedIds: [ORG_A] }),
    effectiveOrganizationId: ORG_B,
    actionRoutes: { before: ok(read(TENANT, [ORG_B])), after: ok(NONE) },
    accessSelf: { before: ok(read(TENANT, [ORG_B])), after: ok(NONE) },
    accessAllActors: { before: ok(read(TENANT, [ORG_B])), after: ok(NONE) },
  },
]

export function expectationFor(outcome: RouteOutcome): RouteExpectation {
  if ('before' in outcome) return ROUTES_USE_READ_SCOPE ? outcome.after : outcome.before
  return outcome
}

export function requestUrl(path: string, testCase: ReadScopeCase, extra: Record<string, string> = {}): string {
  const url = new URL(`http://localhost/api/audit_logs/audit-logs/${path}`)
  if (testCase.requestedOrganizationId) url.searchParams.set('organizationId', testCase.requestedOrganizationId)
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value)
  return url.toString()
}

type ListArgs = {
  tenantId?: string | null
  organizationId?: string | null
  organizationIds?: string[]
}

function predicateFromScope(scope: ReadScopeData): ReadPredicate {
  if (scope.kind === 'none') return NONE
  const tenantId = scope.kind === 'tenant' ? scope.tenantId : null
  const organizationIds = scope.organizations.kind === 'all' ? 'all' : [...scope.organizations.ids]
  return read(tenantId, organizationIds)
}

function predicateFromListArgs(args: ListArgs): ReadPredicate {
  const tenantId = args.tenantId ?? null
  if (args.organizationId) return read(tenantId, [args.organizationId])
  if (Array.isArray(args.organizationIds)) {
    return args.organizationIds.length > 0 ? read(tenantId, [...args.organizationIds]) : NONE
  }
  return read(tenantId, 'all')
}

export type CharacterizedService = {
  list: jest.Mock
  listScoped?: jest.Mock
}

/**
 * Reads the tenant and organization predicate the route handed to the log service,
 * whichever entry point it used. No call at all reads as `none`.
 */
export function readPredicateOf(service: CharacterizedService): ReadPredicate {
  const scopedCall = service.listScoped?.mock.calls.at(-1)
  if (scopedCall) return predicateFromScope(scopedCall[0] as ReadScopeData)
  const listCall = service.list.mock.calls.at(-1)
  if (listCall) return predicateFromListArgs(listCall[0] as ListArgs)
  return NONE
}

export function lastFilters(service: CharacterizedService): Record<string, unknown> {
  const scopedCall = service.listScoped?.mock.calls.at(-1)
  if (scopedCall) return (scopedCall[1] ?? {}) as Record<string, unknown>
  const listCall = service.list.mock.calls.at(-1)
  return (listCall?.[0] ?? {}) as Record<string, unknown>
}

export const EMPTY_PAGE = { items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }

export type CharacterizationHarness = {
  label: string
  handler: (req: Request) => Promise<Response>
  kind: 'actions' | 'access'
  path: string
  service: CharacterizedService
  rbac: { userHasAllFeatures: jest.Mock; resolveFeatureOrganizationAccess: jest.Mock }
  setAuth: (auth: Record<string, unknown> | null) => void
  setFeatureContext: (context: CharacterizationFeatureContext) => void
  listSchema: { parse: (input: unknown) => unknown }
  respondsWithCsv?: boolean
}

type Variant = { name: string; outcome: (testCase: ReadScopeCase) => RouteOutcome | undefined; extra: Record<string, string>; viewTenant: boolean }

function variantsFor(kind: CharacterizationHarness['kind']): Variant[] {
  if (kind === 'actions') {
    return [{ name: 'own rows', outcome: (testCase) => testCase.actionRoutes, extra: {}, viewTenant: false }]
  }
  return [
    { name: 'self read', outcome: (testCase) => testCase.accessSelf, extra: {}, viewTenant: false },
    { name: 'other-actor read', outcome: (testCase) => testCase.accessAllActors, extra: { actorScope: 'all' }, viewTenant: true },
  ]
}

/**
 * Runs every `READ_SCOPE_CASES` row against one route: status, the tenant and organization
 * predicate handed to the log service, and the organization `audit_logs.view_tenant` is
 * checked against (spec actor-visibility table).
 */
type ServiceShape = 'service with listScoped' | 'service replaced without listScoped'

const SERVICE_SHAPES: ServiceShape[] = ['service with listScoped', 'service replaced without listScoped']

function scopeIdsForSchema(scope: ReadScopeData): Record<string, unknown> {
  if (scope.kind === 'none') return {}
  const ids = scope.organizations.kind === 'some' ? scope.organizations.ids : []
  return {
    tenantId: scope.kind === 'tenant' ? scope.tenantId : undefined,
    organizationId: ids.length === 1 ? ids[0] : undefined,
  }
}

function installServiceShape(harness: CharacterizationHarness, shape: ServiceShape): void {
  const service = harness.service as { list: jest.Mock; listScoped?: jest.Mock }
  harness.service.list.mockReset()
  harness.service.list.mockImplementation(async (query: unknown) => {
    harness.listSchema.parse(query)
    return EMPTY_PAGE
  })
  if (shape === 'service replaced without listScoped') {
    delete service.listScoped
    return
  }
  service.listScoped = jest.fn(async (scope: ReadScopeData, filters: Record<string, unknown>) => {
    harness.listSchema.parse({ ...filters, ...scopeIdsForSchema(scope) })
    return EMPTY_PAGE
  })
}

export function describeReadScopeCharacterization(harness: CharacterizationHarness): void {
  describe.each(SERVICE_SHAPES)(`${harness.label} read scope characterization (%s)`, (shape) => {
    afterAll(() => {
      delete (harness.service as { listScoped?: jest.Mock }).listScoped
    })
    const rows = READ_SCOPE_CASES.flatMap((testCase) => variantsFor(harness.kind)
      .map((variant) => ({ testCase, variant, outcome: variant.outcome(testCase) }))
      .filter((row): row is { testCase: ReadScopeCase; variant: Variant; outcome: RouteOutcome } => row.outcome !== undefined)
      .map((row) => [`${row.testCase.rule} (${row.variant.name})`, row] as const))

    it.each(rows)('%s', async (_name, { testCase, variant, outcome }) => {
      installServiceShape(harness, shape)
      harness.rbac.userHasAllFeatures.mockReset()
      harness.rbac.userHasAllFeatures.mockResolvedValue(variant.viewTenant)
      harness.rbac.resolveFeatureOrganizationAccess.mockReset()
      harness.rbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
      harness.setAuth(testCase.auth)
      harness.setFeatureContext(testCase.featureContext)

      const response = await harness.handler(new Request(requestUrl(harness.path, testCase, variant.extra), { method: 'GET' }))
      const expected = expectationFor(outcome)

      expect(response.status).toBe(expected.status)
      expect(readPredicateOf(harness.service)).toEqual(expected.read ?? NONE)
      if (expected.status !== 200) return

      if (harness.respondsWithCsv) {
        const csv = await response.text()
        if (expected.read?.kind === 'none') expect(csv.trim().split('\n')).toHaveLength(1)
      }
      const body = harness.respondsWithCsv ? null : await response.json()
      if (body && expected.read?.kind === 'none') {
        expect(body.items).toEqual([])
        expect(body.total).toBe(0)
      }
      const auth = testCase.auth ?? {}
      expect(harness.rbac.userHasAllFeatures).toHaveBeenCalledWith(
        auth.sub,
        ['audit_logs.view_tenant'],
        { tenantId: auth.tenantId ?? null, organizationId: testCase.effectiveOrganizationId ?? null },
      )
      const checksUnrestrictedGrant = variant.viewTenant && !testCase.effectiveOrganizationId && Boolean(auth.tenantId)
      if (checksUnrestrictedGrant) expect(harness.rbac.resolveFeatureOrganizationAccess).toHaveBeenCalled()
      else expect(harness.rbac.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
      if (body) expect(body.canViewTenant).toBe(variant.viewTenant)
    })

    it('answers 400 with the uuid issue for an honored organization id that is not a UUID', async () => {
      installServiceShape(harness, shape)
      harness.rbac.userHasAllFeatures.mockReset()
      harness.rbac.userHasAllFeatures.mockResolvedValue(true)
      harness.setAuth(tenantAuth(ORG_A))
      harness.setFeatureContext(featureContext({ organizationId: ORG_A, allowedIds: null, filterIds: null }))

      const url = new URL(`http://localhost/api/audit_logs/audit-logs/${harness.path}`)
      url.searchParams.set('organizationId', 'not-a-uuid')
      const response = await harness.handler(new Request(url.toString(), { method: 'GET' }))

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('Validation failed')
      expect(body.details.map((issue: { path: unknown[] }) => issue.path)).toEqual([['organizationId']])
      expect(harness.rbac.userHasAllFeatures).not.toHaveBeenCalledWith(
        expect.anything(),
        ['audit_logs.view_tenant'],
        expect.objectContaining({ organizationId: 'not-a-uuid' }),
      )
    })
  })
}
