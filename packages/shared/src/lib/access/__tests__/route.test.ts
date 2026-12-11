import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { bindRouteFeatureContext } from '../routeContext'
import {
  compileRowAccessPredicatePositional,
  createRecordReadGuard,
  resolveRouteAccessSubject,
  resolveRouteRecordReadGuard,
} from '../route'
import { buildAiToolAccessSubject, resolveAiToolRecordReadGuard } from '../aiTool'
import { createRecordAccessFixture, RECORD_ACCESS_FIXTURE_MASK } from '../__fixtures__/recordAccessFixture'
import type { AccessSubject } from '../types'

const DEALS = 'customers:customer_deal'
const PEOPLE = 'customers:customer_entity'

const subject: AccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: 'ten-1',
  apiKeyId: null,
  requiredFeatures: ['customers.deals.view'],
  effectiveOrganizationId: 'org-1',
}

function containerWithFixture(fixture: ReturnType<typeof createRecordAccessFixture>): AwilixContainer {
  const container = createContainer()
  container.register({
    accessScopeQueryHook: asValue(fixture.queryHook),
    accessScopeFieldHook: asValue(fixture.fieldHook),
  })
  return container
}

function createCompilerDb() {
  return new Kysely<Record<string, Record<string, unknown>>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

describe('resolveRouteAccessSubject', () => {
  test('uses the dispatcher-bound route feature context', () => {
    const request = new Request('http://localhost/api/customers/deals/1')
    bindRouteFeatureContext(request, { requireFeatures: ['customers.deals.view'], effectiveOrganizationId: 'org-2' })
    expect(resolveRouteAccessSubject({ request, auth: { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' } })).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'ten-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.view'],
      effectiveOrganizationId: 'org-2',
    })
  })

  test('falls back to the provided features and the auth organization', () => {
    const subjectFromAuth = resolveRouteAccessSubject({
      request: new Request('http://localhost/api'),
      auth: { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' },
      requiredFeatures: ['customers.people.view'],
    })
    expect(subjectFromAuth).toMatchObject({ requiredFeatures: ['customers.people.view'], effectiveOrganizationId: 'org-1' })
  })

  test('returns null without auth', () => {
    expect(resolveRouteAccessSubject({ request: null, auth: null })).toBeNull()
  })
})

describe('createRecordReadGuard without providers', () => {
  test('is a no-op that never resolves the subject or the entity manager', async () => {
    const container = createContainer()
    const resolveSubject = jest.fn(() => subject)
    const guard = createRecordReadGuard(container, resolveSubject)
    const rows = [{ id: 'a' }, { id: 'b' }]
    expect(guard.isActive).toBe(false)
    expect(guard.subject).toBeNull()
    expect(await guard.canRead(DEALS, 'a')).toBe(true)
    expect(await guard.filterIds(DEALS, ['a', 'b'])).toEqual(['a', 'b'])
    expect(await guard.filterRows(DEALS, rows, (row) => row.id)).toBe(rows)
    expect(await guard.readRows(DEALS, rows)).toBe(rows)
    expect(await guard.projectRows(DEALS, rows)).toBe(rows)
    expect(await guard.projectRecord(DEALS, rows[0])).toBe(rows[0])
    expect(await guard.rowPredicate(DEALS, 'customer_deals')).toBeNull()
    expect(await guard.decision(DEALS)).toEqual({ kind: 'unrestricted' })
    expect(resolveSubject).not.toHaveBeenCalled()
  })

  test('treats a missing container or a duck-typed test double as inert', async () => {
    const throwingDouble = { resolve: () => { throw new Error('unexpected token') } } as unknown as AwilixContainer
    expect(createRecordReadGuard(throwingDouble, subject).isActive).toBe(false)
    expect(createRecordReadGuard(undefined as unknown as AwilixContainer, subject).isActive).toBe(false)
  })
})

describe('createRecordReadGuard with the fixture provider', () => {
  test('denies unreadable records and filters related rows', async () => {
    const fixture = createRecordAccessFixture({
      decisions: { [DEALS]: { kind: 'deny', reason: 'no-access' }, [PEOPLE]: { kind: 'unrestricted' } },
    })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject)
    expect(guard.isActive).toBe(true)
    expect(await guard.canRead(DEALS, 'deal-1')).toBe(false)
    expect(await guard.canRead(PEOPLE, 'person-1')).toBe(true)
    expect(await guard.canRead(PEOPLE, null)).toBe(false)
    expect(await guard.filterRows(DEALS, [{ id: 'deal-1' }], (row) => row.id)).toEqual([])
    expect(await guard.filterRows(PEOPLE, [{ id: 'person-1' }, { id: null }], (row) => row.id)).toEqual([{ id: 'person-1' }])
  })

  test('projects governed fields', async () => {
    const fixture = createRecordAccessFixture({
      fieldLevels: { [DEALS]: { notes: 'hidden', valueAmount: 'masked' } },
    })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject)
    expect(await guard.projectRecord(DEALS, { id: 'deal-1', notes: 'secret', valueAmount: 10, title: 'Deal' })).toEqual({
      id: 'deal-1',
      valueAmount: RECORD_ACCESS_FIXTURE_MASK,
      title: 'Deal',
    })
    expect(await guard.readRows(DEALS, [{ id: 'deal-1', notes: 'secret' }])).toEqual([{ id: 'deal-1' }])
  })

  test('requires a subject once a governed entity is read', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'unrestricted' } } })
    const guard = createRecordReadGuard(containerWithFixture(fixture), null)
    await expect(guard.canRead(DEALS, 'deal-1')).rejects.toThrow('[internal]')
  })

  test('compiles the row predicate into positional SQL for raw queries', async () => {
    const fixture = createRecordAccessFixture({
      decisions: {
        [DEALS]: {
          kind: 'terms',
          terms: [{ op: 'or', terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }, { op: 'in', column: 'status', values: ['open', 'won'] }] }],
          fingerprint: 'own-or-status',
        },
        [PEOPLE]: { kind: 'deny', reason: 'no-access' },
      },
    })
    const guard = resolveRouteRecordReadGuard(containerWithFixture(fixture), {
      request: null,
      auth: { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' },
    })
    const db = createCompilerDb()
    const predicate = await guard.rowPredicate(DEALS, 'customer_deals')
    expect(predicate).not.toBeNull()
    expect(compileRowAccessPredicatePositional(predicate!, db)).toEqual({
      sql: '("customer_deals"."owner_user_id" = ? or "customer_deals"."status" in (?, ?))',
      parameters: ['user-1', 'open', 'won'],
    })
    const denied = await guard.rowPredicate(PEOPLE, 'customer_entities')
    expect(compileRowAccessPredicatePositional(denied!, db)).toEqual({ sql: 'false', parameters: [] })
  })
})

describe('createRecordReadGuard with an organization scope', () => {
  const scoped = { organizationScope: { allowedOrganizationIds: ['org-1'] } }
  const rows = [
    { id: 'deal-1', organizationId: 'org-1' },
    { id: 'deal-2', organizationId: 'org-2' },
    { id: 'deal-3', organization_id: 'org-1' },
    { id: 'deal-4', organizationId: null },
  ]

  test('without providers, a record inside the scope is readable and one outside is not', async () => {
    const guard = createRecordReadGuard(createContainer(), subject, scoped)
    expect(guard.isActive).toBe(false)
    expect(guard.organizationScope).toEqual({ allowedOrganizationIds: ['org-1'] })
    expect(await guard.canRead(DEALS, 'deal-1', { organizationId: 'org-1' })).toBe(true)
    expect(await guard.canRead(DEALS, 'deal-2', { organizationId: 'org-2' })).toBe(false)
    expect(await guard.canRead(DEALS, 'deal-4', { organizationId: null })).toBe(false)
    expect(await guard.canRead(DEALS, 'deal-1')).toBe(false)
    expect(await guard.filterRows(DEALS, rows, (row) => row.id)).toEqual([rows[0], rows[2]])
    expect(await guard.readRows(DEALS, rows)).toEqual([rows[0], rows[2]])
    expect(guard.isOrganizationReadable('org-1')).toBe(true)
    expect(guard.isOrganizationReadable('org-2')).toBe(false)
  })

  test('with a provider, the organization check runs before the row decision', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'unrestricted' } } })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject, scoped)
    expect(await guard.canRead(DEALS, 'deal-1', { organizationId: 'org-1' })).toBe(true)
    fixture.reset()
    expect(await guard.canRead(DEALS, 'deal-2', { organizationId: 'org-2' })).toBe(false)
    expect(fixture.decideCalls).toHaveLength(0)
    expect(await guard.readRows(DEALS, rows, undefined, (row) => row.organizationId ?? row.organization_id)).toEqual([rows[0], rows[2]])
  })

  test('a provider denial still wins inside the scope', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'deny', reason: 'no-access' } } })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject, scoped)
    expect(await guard.canRead(DEALS, 'deal-1', { organizationId: 'org-1' })).toBe(false)
  })

  test('an empty allow-list reads nothing', async () => {
    const guard = createRecordReadGuard(createContainer(), subject, { organizationScope: { allowedOrganizationIds: [] } })
    expect(await guard.canRead(DEALS, 'deal-1', { organizationId: 'org-1' })).toBe(false)
    expect(await guard.readRows(DEALS, rows)).toEqual([])
  })

  test.each([
    ['no options', undefined],
    ['a null scope', { organizationScope: null }],
    ['an all-organizations scope', { organizationScope: { allowedOrganizationIds: null } }],
  ])('%s keeps the legacy behaviour', async (_label, options) => {
    const inert = createRecordReadGuard(createContainer(), subject, options)
    expect(inert.organizationScope).toBeNull()
    expect(await inert.canRead(DEALS, 'deal-2')).toBe(true)
    expect(await inert.canRead(DEALS, 'deal-2', { organizationId: 'org-2' })).toBe(true)
    expect(await inert.filterRows(DEALS, rows, (row) => row.id)).toBe(rows)
    expect(await inert.readRows(DEALS, rows)).toBe(rows)

    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'unrestricted' } } })
    const active = createRecordReadGuard(containerWithFixture(fixture), subject, options)
    expect(await active.canRead(DEALS, 'deal-2')).toBe(true)
    expect(await active.filterRows(DEALS, rows, (row) => row.id)).toEqual(rows)
  })

  test('route and AI tool helpers forward the scope', async () => {
    const auth = { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' }
    const routeGuard = resolveRouteRecordReadGuard(createContainer(), { request: null, auth }, scoped)
    expect(await routeGuard.canRead(DEALS, 'deal-2', { organizationId: 'org-2' })).toBe(false)
    const aiGuard = resolveAiToolRecordReadGuard(
      { tenantId: 'ten-1', organizationId: 'org-1', userId: 'user-1', container: createContainer() },
      null,
      scoped,
    )
    expect(await aiGuard.canRead(DEALS, 'deal-2', { organizationId: 'org-2' })).toBe(false)
    expect(await aiGuard.canRead(DEALS, 'deal-1', { organizationId: 'org-1' })).toBe(true)
  })
})

describe('RecordReadGuard.ormScope', () => {
  const ormEm = {
    getMetadata: () => ({ find: () => ({ properties: { ownerUserId: { name: 'ownerUserId', fieldNames: ['owner_user_id'] } } }) }),
  }

  test('is unrestricted without providers', async () => {
    const guard = createRecordReadGuard(createContainer(), subject)
    await expect(guard.ormScope(DEALS, ormEm, 'CustomerDeal')).resolves.toEqual({ kind: 'unrestricted' })
  })

  test('reports deny decisions', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'deny', reason: 'not-shared' } } })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject)
    await expect(guard.ormScope(DEALS, ormEm, 'CustomerDeal')).resolves.toEqual({ kind: 'deny' })
  })

  test('compiles column terms into an ORM filter on property names', async () => {
    const fixture = createRecordAccessFixture({
      decisions: { [DEALS]: { kind: 'terms', terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }], fingerprint: 'own' } },
    })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject)
    await expect(guard.ormScope(DEALS, ormEm, 'CustomerDeal')).resolves.toEqual({ kind: 'filter', filter: { ownerUserId: 'user-1' } })
  })

  test('falls back to row filtering when terms cannot map to properties', async () => {
    const fixture = createRecordAccessFixture({
      decisions: {
        [DEALS]: {
          kind: 'terms',
          terms: [{ op: 'exists', table: 'deal_shares', joinColumn: 'deal_id', where: [{ op: 'eq', column: 'user_id', value: 'user-1' }] }],
          fingerprint: 'shared',
        },
      },
    })
    const guard = createRecordReadGuard(containerWithFixture(fixture), subject)
    await expect(guard.ormScope(DEALS, ormEm, 'CustomerDeal')).resolves.toEqual({ kind: 'rows' })
    await expect(guard.ormScope(DEALS, {}, 'CustomerDeal')).resolves.toEqual({ kind: 'rows' })
  })
})

describe('AI tool access subject', () => {
  const container = createContainer()

  test('builds a principal subject from the tool context with declared features', () => {
    expect(buildAiToolAccessSubject(
      { tenantId: 'ten-1', organizationId: 'org-1', userId: 'user-1', container },
      ['customers.deals.view'],
    )).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'ten-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.view'],
      effectiveOrganizationId: 'org-1',
    })
  })

  test('falls back to the tool definition features and keeps the api key', () => {
    expect(buildAiToolAccessSubject({
      tenantId: 'ten-1',
      organizationId: null,
      userId: 'api_key:key-1',
      container,
      tool: { requiredFeatures: ['customers.people.view'] },
    })).toMatchObject({ apiKeyId: 'key-1', requiredFeatures: ['customers.people.view'], effectiveOrganizationId: null })
  })

  test('returns null without a tenant or user', () => {
    expect(buildAiToolAccessSubject({ tenantId: null, organizationId: null, userId: 'user-1', container })).toBeNull()
  })

  test('guards reads with the fixture provider', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'deny', reason: 'no-access' } } })
    const guard = resolveAiToolRecordReadGuard(
      { tenantId: 'ten-1', organizationId: 'org-1', userId: 'user-1', container: containerWithFixture(fixture) },
      ['customers.deals.view'],
    )
    expect(await guard.canRead(DEALS, 'deal-1')).toBe(false)
    expect(fixture.decideCalls[0]?.subject).toMatchObject({ userId: 'user-1', requiredFeatures: ['customers.deals.view'] })
  })
})
