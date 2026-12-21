import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { reindexEntity } from '../lib/reindexer'
import { upsertIndexBatch } from '../lib/batch'
import { buildIndexDoc, upsertIndexRow } from '../lib/indexer'
import { refreshCoverageSnapshot } from '../lib/coverage'
import queryIndexCli, { findUnindexedRecordIds } from '../cli'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/cli/progress', () => ({
  createProgressBar: () => ({ update: () => undefined, complete: () => undefined }),
}))

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: () => null,
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({ customers: { customer_person_profile: 'customers:customer_person_profile' } }),
}))

jest.mock('../lib/batch', () => {
  const actual = jest.requireActual('../lib/batch')
  return { ...actual, upsertIndexBatch: jest.fn() }
})

jest.mock('../lib/jobs', () => ({
  prepareJob: jest.fn(async () => undefined),
  updateJobProgress: jest.fn(async () => undefined),
  finalizeJob: jest.fn(async () => undefined),
}))

jest.mock('../lib/stale', () => ({
  purgeOrphans: jest.fn(async () => undefined),
  retireScopedCatalogueRows: jest.fn(async () => undefined),
}))

const mockCreateRequestContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>
const mockUpsertIndexBatch = upsertIndexBatch as jest.MockedFunction<typeof upsertIndexBatch>
const { upsertIndexBatch: actualUpsertIndexBatch } = jest.requireActual('../lib/batch') as typeof import('../lib/batch')

const PERSON_PROFILE = 'customers:customer_person_profile'
const COMPANY_PROFILE = 'customers:customer_company_profile'
const TENANT = '0e40f2bf-a7ab-465c-8040-20abbd8ad398'
const OTHER_TENANT = '1f51a3ca-b8bc-476d-9151-31bcce9be409'
const ORG = '8a3b2c1d-1111-4222-8333-444455556666'
const OTHER_ORG = '9b4c3d2e-2222-4333-9444-555566667777'
const PROFILE_ID = '5d2f4a8e-7a1b-4c3d-9e8f-0a1b2c3d4e5f'
const PARENT_ID = '9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'

const PROFILE_COLUMNS = ['id', 'organization_id', 'tenant_id', 'entity_id', 'first_name', 'last_name', 'created_at', 'updated_at']
const TODO_COLUMNS = ['id', 'organization_id', 'tenant_id', 'title', 'created_at', 'updated_at', 'deleted_at']

const TABLES: Record<string, { className: string; columns: string[] }> = {
  customer_people: { className: 'CustomerPersonProfile', columns: PROFILE_COLUMNS },
  customer_companies: { className: 'CustomerCompanyProfile', columns: PROFILE_COLUMNS },
  todos: { className: 'Todo', columns: TODO_COLUMNS },
}

type Responder = (query: CompiledQuery) => Array<Record<string, unknown>> | undefined

function createRecordingDb(respond: Responder = () => undefined) {
  const statements: CompiledQuery[] = []
  const answer = (query: CompiledQuery): Array<Record<string, unknown>> => {
    const custom = respond(query)
    if (custom) return custom
    if (!query.sql.includes('"information_schema"."columns"')) return []
    const table = Object.keys(TABLES).find((name) => query.parameters.includes(name))
    const columns = table ? TABLES[table].columns : []
    if (query.sql.includes('"column_name" =')) {
      return query.parameters.some((param) => typeof param === 'string' && columns.includes(param)) ? [{ present: 1 }] : []
    }
    return columns.map((column_name) => ({ column_name }))
  }
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: answer(query) as R[], numAffectedRows: BigInt(0) }
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('[internal] streaming is not supported by the recording driver')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  })
  return { db, statements }
}

function createEm(db: Kysely<Record<string, never>>): EntityManager {
  const metadata = new Map(Object.entries(TABLES).map(([tableName, { className }]) => [className, {
    className,
    tableName,
    properties: {
      tenantId: { fieldNames: ['tenant_id'] },
      organizationId: { fieldNames: ['organization_id'] },
    },
  }]))
  const fakeEm = {
    getKysely: () => db,
    getMetadata: () => ({ find: (className: string) => metadata.get(className), getAll: () => metadata }),
  }
  return fakeEm as unknown as EntityManager
}

const countOneRow: Responder = (query) => (query.sql.startsWith('select count(*)') ? [{ count: 1 }] : undefined)

const sqlTouching = (statements: CompiledQuery[], table: string) =>
  statements.filter((statement) => statement.sql.includes(`from "${table}"`)).map((statement) => statement.sql)

const parentActiveOn = (profileRef: string) =>
  `exists (select 1 from "customer_entities" as "parent_entity" where "parent_entity"."id" = ${profileRef}."entity_id" and "parent_entity"."tenant_id" = ${profileRef}."tenant_id" and "parent_entity"."organization_id" = ${profileRef}."organization_id" and "parent_entity"."deleted_at" is null)`

async function runCli(name: string, args: string[]) {
  const command = queryIndexCli.find((entry) => entry.command === name)
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    await command!.run(args)
    return { warnings: warn.mock.calls.map((call) => String(call[0])), logs: log.mock.calls.map((call) => String(call[0])) }
  } finally {
    log.mockRestore()
    warn.mockRestore()
  }
}

function useContainer(db: Kysely<Record<string, never>>) {
  const emitEvent = jest.fn(async () => undefined)
  const em = createEm(db)
  const container = { resolve: (name: string) => (name === 'eventBus' ? { emitEvent } : em) }
  mockCreateRequestContainer.mockResolvedValue(container as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  return { emitEvent }
}

describe('query index skips customer profiles whose parent entity is soft-deleted (#8638)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUpsertIndexBatch.mockResolvedValue({ attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0 })
  })

  it.each([
    [PERSON_PROFILE, 'customer_people'],
    [COMPANY_PROFILE, 'customer_companies'],
  ])('reindexEntity reads %s rows only when the parent is active', async (entityType, table) => {
    const { db, statements } = createRecordingDb(countOneRow)

    await reindexEntity(createEm(db), { entityType, tenantId: TENANT, organizationId: ORG, force: true })

    const sourceStatements = sqlTouching(statements, table)
    expect(sourceStatements.length).toBeGreaterThanOrEqual(2)
    for (const statement of sourceStatements) expect(statement).toContain(parentActiveOn('"b"'))
  })

  it('applies the parent predicate inside a partitioned reindex', async () => {
    const { db, statements } = createRecordingDb(countOneRow)

    await reindexEntity(createEm(db), { entityType: PERSON_PROFILE, tenantId: TENANT, organizationId: ORG, force: true, partitionCount: 2, partitionIndex: 1 })

    const sourceStatements = sqlTouching(statements, 'customer_people')
    const partitionStatements = sourceStatements.filter((statement) => statement.includes('hashtext(b.id::text)'))
    expect(partitionStatements.length).toBeGreaterThanOrEqual(1)
    for (const statement of sourceStatements) expect(statement).toContain(parentActiveOn('"b"'))
  })

  it('leaves the source query of other entity types unchanged', async () => {
    const { db, statements } = createRecordingDb(countOneRow)

    await reindexEntity(createEm(db), { entityType: 'example:todo', tenantId: TENANT, organizationId: ORG, force: true })

    const sourceStatements = sqlTouching(statements, 'todos')
    expect(sourceStatements.length).toBeGreaterThanOrEqual(2)
    for (const statement of sourceStatements) {
      expect(statement).not.toContain('customer_entities')
      expect(statement).toContain('"b"."deleted_at" is null')
    }
  })

  it('counts coverage base rows only for profiles with an active parent', async () => {
    const { db, statements } = createRecordingDb()

    await refreshCoverageSnapshot(createEm(db), { entityType: PERSON_PROFILE, tenantId: TENANT, organizationId: ORG })

    const baseCounts = sqlTouching(statements, 'customer_people')
    expect(baseCounts).toHaveLength(1)
    expect(baseCounts[0]).toContain(parentActiveOn('"b"'))
  })

  it('keeps soft-deleted parents in a withDeleted coverage count', async () => {
    const { db, statements } = createRecordingDb()

    await refreshCoverageSnapshot(createEm(db), { entityType: PERSON_PROFILE, tenantId: TENANT, organizationId: ORG, withDeleted: true })

    const baseCounts = sqlTouching(statements, 'customer_people')
    expect(baseCounts).toHaveLength(1)
    expect(baseCounts[0]).not.toContain('customer_entities')
  })

  it('findUnindexedRecordIds lists only profiles with an active parent', async () => {
    const { db, statements } = createRecordingDb()

    await findUnindexedRecordIds(db, { entityType: PERSON_PROFILE, tableName: 'customer_people', tenantId: TENANT, organizationId: ORG, limit: 10 })

    const sourceStatements = sqlTouching(statements, 'customer_people')
    expect(sourceStatements).toHaveLength(1)
    expect(sourceStatements[0]).toContain(parentActiveOn('"b"'))
  })

  it('query_index rebuild selects profiles only when the parent is active, without a deleted_at warning', async () => {
    const { db, statements } = createRecordingDb((query) => (
      query.sql.includes('from "customer_people"') ? [{ count: 0 }] : undefined
    ))
    useContainer(db)

    const { warnings } = await runCli('rebuild', ['--entity', PERSON_PROFILE, '--tenant', TENANT, '--org', ORG])

    const sourceStatements = sqlTouching(statements, 'customer_people')
    expect(sourceStatements).toHaveLength(1)
    expect(sourceStatements[0]).toContain(parentActiveOn('"customer_people"'))
    expect(warnings.filter((warning) => warning.includes('does not expose deleted_at'))).toEqual([])
  })

  it('query_index rebuild --withDeleted keeps profiles of soft-deleted parents', async () => {
    const { db, statements } = createRecordingDb((query) => (
      query.sql.includes('from "customer_people"') ? [{ count: 0 }] : undefined
    ))
    useContainer(db)

    await runCli('rebuild', ['--entity', PERSON_PROFILE, '--tenant', TENANT, '--org', ORG, '--withDeleted'])

    const sourceStatements = sqlTouching(statements, 'customer_people')
    expect(sourceStatements).toHaveLength(1)
    expect(sourceStatements[0]).not.toContain('customer_entities')
  })

  it('query_index rebuild-all applies the parent predicate to profile types', async () => {
    const { db, statements } = createRecordingDb((query) => (
      query.sql.includes('from "customer_people"') ? [{ count: 0 }] : undefined
    ))
    useContainer(db)

    const { warnings } = await runCli('rebuild-all', ['--tenant', TENANT, '--org', ORG])

    const sourceStatements = sqlTouching(statements, 'customer_people')
    expect(sourceStatements).toHaveLength(1)
    expect(sourceStatements[0]).toContain(parentActiveOn('"customer_people"'))
    expect(warnings.filter((warning) => warning.includes('does not expose deleted_at'))).toEqual([])
  })

  describe('single-record path', () => {
    const profileRow = { id: PROFILE_ID, entity_id: PARENT_ID, tenant_id: TENANT, organization_id: ORG, first_name: 'Ghost', last_name: 'Person' }
    const parentRow = (deletedAt: Date | null) => ({
      id: PARENT_ID,
      tenant_id: TENANT,
      organization_id: ORG,
      kind: 'person',
      display_name: 'Ghost Person',
      deleted_at: deletedAt,
    })
    const respondWith = (deletedAt: Date | null): Responder => (query) => {
      if (query.sql.includes('from "customer_people"')) return [profileRow]
      if (query.sql.includes('from "customer_entities"')) return [parentRow(deletedAt)]
      if (query.sql.includes('from "search_token_entity_types"')) return [{ id: 1, name: PERSON_PROFILE }]
      return undefined
    }
    const args = { entityType: PERSON_PROFILE, recordId: PROFILE_ID, tenantId: TENANT, organizationId: ORG }

    it('builds no document for a profile whose parent is soft-deleted', async () => {
      const { db } = createRecordingDb(respondWith(new Date('2026-11-01T00:00:00Z')))

      await expect(buildIndexDoc(createEm(db), args)).resolves.toBeNull()
    })

    it('still builds the document while the parent is active', async () => {
      const { db } = createRecordingDb(respondWith(null))

      const doc = await buildIndexDoc(createEm(db), args)

      expect(doc).toEqual(expect.objectContaining({ id: PROFILE_ID, display_name: 'Ghost Person', first_name: 'Ghost' }))
    })

    it('upsertIndexRow removes the projection and tokens instead of reviving them', async () => {
      const { db, statements } = createRecordingDb((query) => {
        if (query.sql.includes('from "entity_indexes"') && query.sql.startsWith('select')) return [{ id: 'index-row', deleted_at: null }]
        return respondWith(new Date('2026-11-01T00:00:00Z'))(query)
      })

      const result = await upsertIndexRow(createEm(db), args)

      expect(result.doc).toBeNull()
      const writes = statements.map((statement) => statement.sql).filter((statement) => !statement.startsWith('select'))
      expect(writes.some((statement) => statement.startsWith('delete from "entity_indexes"'))).toBe(true)
      expect(writes.some((statement) => statement.startsWith('delete from "search_tokens"'))).toBe(true)
      expect(writes.some((statement) => statement.startsWith('insert into "entity_indexes"'))).toBe(false)
    })

    it('query_index rebuild --record removes the projection of a profile whose parent is soft-deleted', async () => {
      const { db, statements } = createRecordingDb((query) => {
        if (query.sql.includes('from "customer_people"') && query.sql.includes('customer_entities')) return []
        if (query.sql.includes('from "entity_indexes"') && query.sql.startsWith('select')) return [{ id: 'index-row', deleted_at: null }]
        return respondWith(new Date('2026-11-01T00:00:00Z'))(query)
      })
      const { emitEvent } = useContainer(db)

      const { logs } = await runCli('rebuild', ['--entity', PERSON_PROFILE, '--record', PROFILE_ID, '--tenant', TENANT, '--org', ORG])

      expect(emitEvent).toHaveBeenCalledWith(
        'search.delete_record',
        { entityId: PERSON_PROFILE, recordId: PROFILE_ID, organizationId: ORG, tenantId: TENANT },
        { rethrowHandlerErrors: true },
      )
      expect(logs.some((line) => line.startsWith(`Removed index entry for ${PERSON_PROFILE} record ${PROFILE_ID}`))).toBe(true)
      expect(logs.some((line) => line.startsWith('No matching row found'))).toBe(false)

      const writes = statements.map((statement) => statement.sql).filter((statement) => !statement.startsWith('select'))
      expect(writes.some((statement) => statement.startsWith('delete from "entity_indexes"'))).toBe(true)
      expect(writes.some((statement) => statement.startsWith('delete from "search_tokens"'))).toBe(true)
      expect(writes.some((statement) => statement.startsWith('insert into "entity_indexes"'))).toBe(false)
      expect(mockUpsertIndexBatch).not.toHaveBeenCalled()
    })
  })

  describe.each([
    [PERSON_PROFILE, 'customer_people', 'person'],
    [COMPANY_PROFILE, 'customer_companies', 'company'],
  ] as const)('parent tenant and organization scope enforcement for %s', (entityType, table, kind) => {
    const profileRow = {
      id: PROFILE_ID,
      entity_id: PARENT_ID,
      tenant_id: TENANT,
      organization_id: ORG,
      first_name: kind === 'person' ? 'Scoped' : undefined,
      last_name: kind === 'person' ? 'Profile' : undefined,
      brand_name: kind === 'company' ? 'Scoped Co' : undefined,
    }
    const makeParent = (tenantId: string, organizationId: string, displayName: string) => ({
      id: PARENT_ID,
      tenant_id: tenantId,
      organization_id: organizationId,
      kind,
      display_name: displayName,
      primary_email: `${displayName.toLowerCase().replace(/\s+/g, '.')}@example.com`,
      deleted_at: null,
    })
    const args = { entityType, recordId: PROFILE_ID, tenantId: TENANT, organizationId: ORG }

    it('enforces matching tenant_id and organization_id in CLI rebuild source queries', async () => {
      const { db, statements } = createRecordingDb((query) => (
        query.sql.includes(`from "${table}"`) ? [{ count: 0 }] : undefined
      ))
      useContainer(db)

      await runCli('rebuild', ['--entity', entityType, '--tenant', TENANT, '--org', ORG])

      const sourceStatements = sqlTouching(statements, table)
      expect(sourceStatements).toHaveLength(1)
      expect(sourceStatements[0]).toContain(parentActiveOn(`"${table}"`))
    })

    it('merges a valid same-scope parent in single-record and batch indexing (control)', async () => {
      const validParent = makeParent(TENANT, ORG, 'Same Scope Parent')
      const { db, statements } = createRecordingDb((query) => {
        if (query.sql.includes(`from "${table}"`)) return [profileRow]
        if (query.sql.includes('from "customer_entities"')) return [validParent]
        if (query.sql.includes('from "search_token_entity_types"')) return [{ id: 1, name: entityType }]
        return undefined
      })

      const doc = await buildIndexDoc(createEm(db), args)
      expect(doc).toEqual(expect.objectContaining({ id: PROFILE_ID, display_name: 'Same Scope Parent' }))

      const parentLookup = statements.find((statement) => statement.sql.includes('from "customer_entities"'))
      expect(parentLookup?.sql).toContain('"tenant_id" =')
      expect(parentLookup?.sql).toContain('"organization_id" =')
      expect(parentLookup?.parameters).toEqual(expect.arrayContaining([PARENT_ID, TENANT, ORG]))

      const batchDb = createRecordingDb((query) => {
        if (query.sql.includes('from "customer_entities"')) return [validParent]
        return undefined
      })
      const batchResult = await actualUpsertIndexBatch(
        batchDb.db as unknown as Parameters<typeof actualUpsertIndexBatch>[0],
        entityType,
        [profileRow],
        { tenantId: TENANT, orgId: ORG },
        { encryptionService: { getEncryptedFieldNames: async () => [] } },
      )
      expect(batchResult.written).toBe(1)
      const batchParentLookup = batchDb.statements.find((statement) => statement.sql.includes('from "customer_entities"'))
      expect(batchParentLookup?.sql).toContain('"tenant_id" in')
      expect(batchParentLookup?.sql).toContain('"organization_id" in')
      const insertStmt = batchDb.statements.find((statement) => statement.sql.startsWith('insert into "entity_indexes"'))
      expect(JSON.stringify(insertStmt?.parameters ?? [])).toContain('Same Scope Parent')
    })

    it.each([
      ['different tenant', OTHER_TENANT, ORG, 'Foreign Tenant Parent'],
      ['different organization in same tenant', TENANT, OTHER_ORG, 'Foreign Org Parent'],
    ])('treats a parent in a %s as missing in single-record indexing, rebuild --record, and batch merge', async (_label, parentTenant, parentOrg, leakedName) => {
      const foreignParent = makeParent(parentTenant, parentOrg, leakedName)
      const respondForeign: Responder = (query) => {
        if (query.sql.includes(`from "${table}"`)) return [profileRow]
        if (query.sql.includes('from "customer_entities"')) return [foreignParent]
        if (query.sql.includes('from "search_token_entity_types"')) return [{ id: 1, name: entityType }]
        return undefined
      }

      // Single-record buildIndexDoc returns null even if the driver returns the mismatched parent row
      const { db: docDb } = createRecordingDb(respondForeign)
      await expect(buildIndexDoc(createEm(docDb), args)).resolves.toBeNull()

      // Single-record upsertIndexRow removes stale projection and tokens instead of reviving or merging
      const { db: upsertDb, statements: upsertStatements } = createRecordingDb((query) => {
        if (query.sql.includes('from "entity_indexes"') && query.sql.startsWith('select')) return [{ id: 'index-row', deleted_at: null }]
        return respondForeign(query)
      })
      const upsertResult = await upsertIndexRow(createEm(upsertDb), args)
      expect(upsertResult.doc).toBeNull()
      const upsertWrites = upsertStatements.map((statement) => statement.sql).filter((statement) => !statement.startsWith('select'))
      expect(upsertWrites.some((statement) => statement.startsWith('delete from "entity_indexes"'))).toBe(true)
      expect(upsertWrites.some((statement) => statement.startsWith('delete from "search_tokens"'))).toBe(true)
      expect(upsertWrites.some((statement) => statement.startsWith('insert into "entity_indexes"'))).toBe(false)

      // CLI rebuild --record excludes the profile via the scoped predicate and cleans up stale index state
      const { db: cliDb, statements: cliStatements } = createRecordingDb((query) => {
        if (query.sql.includes(`from "${table}"`) && query.sql.includes('customer_entities')) return []
        if (query.sql.includes('from "entity_indexes"') && query.sql.startsWith('select')) return [{ id: 'index-row', deleted_at: null }]
        return respondForeign(query)
      })
      const { emitEvent } = useContainer(cliDb)
      await runCli('rebuild', ['--entity', entityType, '--record', PROFILE_ID, '--tenant', TENANT, '--org', ORG])
      expect(emitEvent).toHaveBeenCalledWith(
        'search.delete_record',
        { entityId: entityType, recordId: PROFILE_ID, organizationId: ORG, tenantId: TENANT },
        { rethrowHandlerErrors: true },
      )
      expect(mockUpsertIndexBatch).not.toHaveBeenCalled()
      const cliWrites = cliStatements.map((statement) => statement.sql).filter((statement) => !statement.startsWith('select'))
      expect(cliWrites.some((statement) => statement.startsWith('delete from "entity_indexes"'))).toBe(true)
      expect(cliWrites.some((statement) => statement.startsWith('insert into "entity_indexes"'))).toBe(false)

      // Batch loader refuses to merge mismatched-scope parent fields even if returned in a multi-scope batch
      const batchDb = createRecordingDb((query) => {
        if (query.sql.includes('from "customer_entities"')) return [foreignParent]
        return undefined
      })
      await actualUpsertIndexBatch(
        batchDb.db as unknown as Parameters<typeof actualUpsertIndexBatch>[0],
        entityType,
        [profileRow],
        { tenantId: TENANT, orgId: ORG },
        { encryptionService: { getEncryptedFieldNames: async () => [] } },
      )
      const insertStmt = batchDb.statements.find((statement) => statement.sql.startsWith('insert into "entity_indexes"'))
      expect(JSON.stringify(insertStmt?.parameters ?? [])).not.toContain(leakedName)
      expect(JSON.stringify(insertStmt?.parameters ?? [])).not.toContain('primary_email')
    })
  })
})
