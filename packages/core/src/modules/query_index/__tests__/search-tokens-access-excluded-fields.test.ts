import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import {
  collectNormalizedSearchTokens,
  replaceSearchTokensForBatch,
  replaceSearchTokensForRecord,
  resolveSearchTokenAccessExcludedFields,
  setSearchTokenAccessExcludedFieldsResolver,
  type SearchTokenRow,
} from '../lib/search-tokens'

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  createKmsService: jest.fn(() => ({})),
  resolveEncryptionMode: jest.fn(() => 'disabled'),
}))

type TokenDatabase = { search_tokens: SearchTokenRow & { created_at: Date } }

const ENTITY = 'example:widget'
const TENANT_ID = 'tenant-1'
const doc = {
  display_name: 'Ada Lovelace',
  salary_note: 'confidential bonus',
  code_name: 'hidden treasure',
}

function createRecordingDb() {
  const statements: CompiledQuery[] = []
  const db = new Kysely<TokenDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query') statements.push(event.query)
    },
  })
  return { db, statements }
}

function insertedFields(statements: CompiledQuery[]): Set<string> {
  const fields = new Set<string>()
  for (const statement of statements) {
    if (!statement.sql.startsWith('insert into "search_tokens"')) continue
    for (const parameter of statement.parameters) {
      if (typeof parameter === 'string' && Object.prototype.hasOwnProperty.call(doc, parameter)) fields.add(parameter)
    }
  }
  return fields
}

function tokenFields(accessExcludedFields?: ReadonlySet<string>): Set<string> {
  return new Set(collectNormalizedSearchTokens({
    entityType: ENTITY,
    recordId: 'record-1',
    tenantId: TENANT_ID,
    doc,
    guardCiphertext: false,
    accessExcludedFields,
  }).map((entry) => entry.field))
}

function registerFixture(excluded: Record<string, string[]>) {
  const fixture = createRecordAccessFixture({ excludedIndexFields: excluded })
  setSearchTokenAccessExcludedFieldsResolver(async (entityType, tenantId) =>
    fixture.queryHook.excludedIndexFields ? fixture.queryHook.excludedIndexFields(entityType, tenantId) : [])
}

describe('search tokens honour record access excludedIndexFields', () => {
  const originalEnabled = process.env.OM_SEARCH_ENABLED

  beforeEach(() => {
    process.env.OM_SEARCH_ENABLED = 'true'
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterEach(() => {
    setSearchTokenAccessExcludedFieldsResolver(null)
    setSearchTokenStorageModeForTests(null)
    if (originalEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalEnabled
  })

  it('produces no tokens for excluded fields in either naming convention', () => {
    const fields = tokenFields(new Set(['salaryNote', 'codeName']))
    expect(fields).toEqual(new Set(['display_name']))
  })

  it('keeps identical tokens without a hook', async () => {
    expect(await resolveSearchTokenAccessExcludedFields(ENTITY, TENANT_ID)).toBeUndefined()
    const withoutHook = collectNormalizedSearchTokens({ entityType: ENTITY, recordId: 'record-1', tenantId: TENANT_ID, doc, guardCiphertext: false })
    const withEmptySet = collectNormalizedSearchTokens({
      entityType: ENTITY, recordId: 'record-1', tenantId: TENANT_ID, doc, guardCiphertext: false, accessExcludedFields: new Set(),
    })
    expect(withEmptySet).toEqual(withoutHook)
    expect(new Set(withoutHook.map((entry) => entry.field))).toEqual(new Set(Object.keys(doc)))
  })

  it('record writer resolves exclusions through the registered hook', async () => {
    registerFixture({ [ENTITY]: ['salary_note', 'code_name'] })
    const { db, statements } = createRecordingDb()
    await replaceSearchTokensForRecord(db, {
      entityType: ENTITY, recordId: 'record-1', organizationId: 'org-1', tenantId: TENANT_ID, doc, guardCiphertext: false,
    })
    expect(insertedFields(statements)).toEqual(new Set(['display_name']))
    await db.destroy()
  })

  it('batch writer resolves exclusions through the registered hook', async () => {
    registerFixture({ [ENTITY]: ['salary_note'] })
    const { db, statements } = createRecordingDb()
    await replaceSearchTokensForBatch(db, [{
      entityType: ENTITY, recordId: 'record-1', organizationId: 'org-1', tenantId: TENANT_ID, doc, guardCiphertext: false,
    }])
    expect(insertedFields(statements)).toEqual(new Set(['display_name', 'code_name']))
    await db.destroy()
  })

  it('record writer output is unchanged when the hook excludes nothing for the entity', async () => {
    const { db: baselineDb, statements: baseline } = createRecordingDb()
    await replaceSearchTokensForRecord(baselineDb, {
      entityType: ENTITY, recordId: 'record-1', organizationId: 'org-1', tenantId: TENANT_ID, doc, guardCiphertext: false,
    })
    registerFixture({ 'example:other': ['display_name'] })
    const { db, statements } = createRecordingDb()
    await replaceSearchTokensForRecord(db, {
      entityType: ENTITY, recordId: 'record-1', organizationId: 'org-1', tenantId: TENANT_ID, doc, guardCiphertext: false,
    })
    expect(statements.map((statement) => [statement.sql, statement.parameters])).toEqual(
      baseline.map((statement) => [statement.sql, statement.parameters]),
    )
    await Promise.all([baselineDb.destroy(), db.destroy()])
  })
})
