import { asValue, createContainer } from 'awilix'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely'
import { createKyselyIdQueryRunner, createRecordAccess, getRecordAccess, type RecordAccessEntityManager, type RecordAccessIdQuery } from '../facade'
import { AccessHookContractError, AccessSubjectRequiredError } from '../errors'
import { systemAccessSubject } from '../subject'
import { createRecordAccessFixture, RECORD_ACCESS_FIXTURE_MASK } from '../__fixtures__/recordAccessFixture'
import type { AccessSubject } from '../types'

const DEALS = 'customers:customer_deal'
const PEOPLE = 'customers:customer_person'

const subject: AccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: 'ten-1',
  apiKeyId: null,
  requiredFeatures: ['customers.deals.view'],
  effectiveOrganizationId: 'org-1',
}

describe('getRecordAccess without providers', () => {
  test('is inert and returns inputs unchanged', async () => {
    const container = createContainer()
    const access = getRecordAccess(container)
    expect(access.isActive).toBe(false)
    expect(access.queryHook).toBeNull()
    expect(access.fieldHook).toBeNull()
    expect(await access.decide(DEALS, null)).toEqual({ kind: 'unrestricted' })
    expect(await access.filterReadableIds(DEALS, null, ['a', 'b'])).toEqual(['a', 'b'])
    expect(await access.assertReadable(DEALS, undefined, 'a')).toBe(true)
    const record = { id: 'a', title: 'Deal' }
    expect(await access.projectRecord(DEALS, null, record)).toBe(record)
    const rows = [record]
    expect(await access.projectRows(DEALS, null, rows)).toBe(rows)
  })

  test('is cached per container', () => {
    const container = createContainer()
    expect(getRecordAccess(container)).toBe(getRecordAccess(container))
    expect(getRecordAccess(createContainer())).not.toBe(getRecordAccess(container))
  })

  test('fails closed when a registered query hook does not implement the contract', () => {
    const container = createContainer()
    container.register({ accessScopeQueryHook: asValue({}) })
    expect(() => getRecordAccess(container)).toThrow(AccessHookContractError)
  })

  test('fails closed when a registered field hook does not implement the contract', () => {
    const container = createContainer()
    container.register({ accessScopeFieldHook: asValue({ validateQuery: () => {} }) })
    expect(() => getRecordAccess(container)).toThrow(AccessHookContractError)
  })

  test('a resolver without registration metadata stays inert when values do not match the contract', () => {
    const stub = { resolve: () => ({}) } as unknown as Parameters<typeof getRecordAccess>[0]
    expect(getRecordAccess(stub).isActive).toBe(false)
  })

  test('stays inert when a hook is registered as null (disabled provider)', () => {
    const container = createContainer()
    container.register({ accessScopeQueryHook: asValue(null), accessScopeFieldHook: asValue(null) })
    expect(getRecordAccess(container).isActive).toBe(false)
  })
})

describe('getRecordAccess with the fixture provider', () => {
  function setup() {
    const fixture = createRecordAccessFixture({
      decisions: {
        [DEALS]: { kind: 'terms', terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }], fingerprint: 'own' },
        [PEOPLE]: { kind: 'deny', reason: 'no-access' },
      },
      fieldLevels: { [DEALS]: { value_amount: 'masked', notes: 'hidden' } },
    })
    const container = createContainer()
    container.register({
      accessScopeQueryHook: asValue(fixture.queryHook),
      accessScopeFieldHook: asValue(fixture.fieldHook),
    })
    return { fixture, container }
  }

  test('resolves both hooks and caches decisions per entity and subject', async () => {
    const { fixture, container } = setup()
    const access = getRecordAccess(container)
    expect(access.isActive).toBe(true)
    const first = await access.decide(DEALS, subject)
    const second = await access.decide(DEALS, { ...subject, requiredFeatures: [...subject.requiredFeatures] })
    expect(first).toBe(second)
    expect(fixture.decideCalls).toHaveLength(1)
    await access.decide(DEALS, { ...subject, effectiveOrganizationId: 'org-2' })
    expect(fixture.decideCalls).toHaveLength(2)
    expect(await access.decide('catalog:catalog_product', null)).toEqual({ kind: 'unrestricted' })
  })

  test('a governed entity without a subject raises', async () => {
    const { container } = setup()
    await expect(getRecordAccess(container).decide(DEALS, null)).rejects.toBeInstanceOf(AccessSubjectRequiredError)
  })

  test('deny short-circuits filterReadableIds and assertReadable', async () => {
    const { container } = setup()
    const access = getRecordAccess(container)
    expect(await access.filterReadableIds(PEOPLE, subject, ['p1'])).toEqual([])
    expect(await access.assertReadable(PEOPLE, subject, ['p1'])).toBe(false)
  })

  test('projectRecord masks and drops fields', async () => {
    const { container } = setup()
    const projected = await getRecordAccess(container)
      .projectRecord(DEALS, subject, { id: 'd1', title: 'Deal', value_amount: '10.00', notes: 'secret' })
    expect(projected).toEqual({ id: 'd1', title: 'Deal', value_amount: RECORD_ACCESS_FIXTURE_MASK })
  })
})

describe('createRecordAccess field hook governs', () => {
  const fieldLevels = { [DEALS]: { value_amount: 'masked' as const, notes: 'hidden' as const } }
  const row = { id: 'p1', value_amount: '10.00', notes: 'secret' }

  test('an ungoverned entity is not projected and needs no subject', async () => {
    const fixture = createRecordAccessFixture({ fieldLevels })
    const access = createRecordAccess({ fieldHook: fixture.fieldHook })
    const rows = [row]
    expect(await access.projectRows(PEOPLE, null, rows)).toBe(rows)
    expect(await access.projectRows(PEOPLE, subject, rows)).toBe(rows)
    expect(await access.projectRecord(PEOPLE, undefined, row)).toBe(row)
    expect(fixture.projectCalls).toHaveLength(0)
  })

  test('a governed entity is still projected and still requires a subject', async () => {
    const fixture = createRecordAccessFixture({ fieldLevels })
    const access = createRecordAccess({ fieldHook: fixture.fieldHook })
    expect(await access.projectRecord(DEALS, subject, row)).toEqual({ id: 'p1', value_amount: RECORD_ACCESS_FIXTURE_MASK })
    await expect(access.projectRows(DEALS, null, [row])).rejects.toBeInstanceOf(AccessSubjectRequiredError)
    expect(fixture.projectCalls).toHaveLength(1)
  })

  test('a field hook without governs projects every entity and requires a subject', async () => {
    const fixture = createRecordAccessFixture({ fieldLevels })
    const access = createRecordAccess({
      fieldHook: { validateQuery: fixture.fieldHook.validateQuery, projectRows: fixture.fieldHook.projectRows },
    })
    await access.projectRows(PEOPLE, subject, [row])
    expect(fixture.projectCalls).toEqual([{ entityId: PEOPLE, subject }])
    await expect(access.projectRows(PEOPLE, null, [row])).rejects.toBeInstanceOf(AccessSubjectRequiredError)
  })
})

describe('createRecordAccess with terms', () => {
  test('filterReadableIds runs one id query and preserves input order', async () => {
    const fixture = createRecordAccessFixture({
      decisions: { [DEALS]: { kind: 'terms', terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }], fingerprint: 'own' } },
    })
    const queries: RecordAccessIdQuery[] = []
    const access = createRecordAccess({
      queryHook: fixture.queryHook,
      runIdQuery: async (query) => {
        queries.push(query)
        return ['c', 'a']
      },
    })
    expect(await access.filterReadableIds(DEALS, subject, ['a', 'b', 'c', 'a'])).toEqual(['a', 'c', 'a'])
    expect(queries).toHaveLength(1)
    expect(queries[0].ids).toEqual(['a', 'b', 'c'])
    expect(queries[0].decision.fingerprint).toBe('own')
    expect(await access.assertReadable(DEALS, subject, ['a', 'c'])).toBe(true)
    expect(await access.assertReadable(DEALS, subject, ['a', 'b'])).toBe(false)
    expect(await access.assertReadable(DEALS, subject, [])).toBe(false)
  })

  test('accepts a system subject', async () => {
    const fixture = createRecordAccessFixture({ decisions: { [DEALS]: { kind: 'unrestricted' } } })
    const access = createRecordAccess({ queryHook: fixture.queryHook })
    expect(await access.filterReadableIds(DEALS, systemAccessSubject('ten-1', 'search-reindex'), ['x'])).toEqual(['x'])
    expect(fixture.decideCalls[0].subject).toEqual({ kind: 'system', tenantId: 'ten-1', reason: 'search-reindex' })
  })

  test('drops a failed decision from the cache', async () => {
    let attempts = 0
    const access = createRecordAccess({
      queryHook: {
        governs: () => true,
        decide: async () => {
          attempts += 1
          if (attempts === 1) throw new Error('boom')
          return { kind: 'unrestricted' }
        },
      },
    })
    await expect(access.decide(DEALS, subject)).rejects.toThrow('boom')
    expect(await access.decide(DEALS, subject)).toEqual({ kind: 'unrestricted' })
  })
})

describe('createKyselyIdQueryRunner', () => {
  test('builds one parameterised query against the registered table', async () => {
    const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiled.sql, parameters: compiled.parameters })
        return { rows: [{ id: 'a' }] as R[] }
      },
      async *streamQuery() {
        throw new Error('not supported')
      },
    }
    const driver: Driver = {
      async init() {},
      async acquireConnection() { return connection },
      async beginTransaction() {},
      async commitTransaction() {},
      async rollbackTransaction() {},
      async releaseConnection() {},
      async destroy() {},
    }
    const db = new Kysely<Record<string, Record<string, unknown>>>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const em = {
      getKysely: () => db,
      getMetadata: () => ({ find: (name: string) => (name === 'CustomerDeal' ? { tableName: 'customer_deals' } : undefined) }),
    }
    const runner = createKyselyIdQueryRunner(() => em as unknown as RecordAccessEntityManager)
    const ids = await runner({
      entityId: DEALS,
      ids: ['a', 'b'],
      decision: { kind: 'terms', terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }], fingerprint: 'own' },
    })
    expect(ids).toEqual(['a'])
    expect(executed).toEqual([{
      sql: 'select "__ra_root"."id"::text as id from "customer_deals" as "__ra_root" where "__ra_root"."id" in ($1, $2) and "__ra_root"."owner_user_id" = $3',
      parameters: ['a', 'b', 'user-1'],
    }])
  })

  test('refuses an unregistered entity', async () => {
    const em = { getKysely: () => ({}), getMetadata: () => ({ find: () => undefined }) }
    const runner = createKyselyIdQueryRunner(() => em as unknown as RecordAccessEntityManager)
    await expect(runner({
      entityId: 'unknown:thing',
      ids: ['a'],
      decision: { kind: 'terms', terms: [], fingerprint: 'none' },
    })).rejects.toThrow('[internal]')
  })
})
