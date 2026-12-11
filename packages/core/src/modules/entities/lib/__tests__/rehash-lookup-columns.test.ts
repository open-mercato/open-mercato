import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely'
import { encryptWithAesGcm, generateDek, hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { rehashLookupColumns } from '../rehash-lookup-columns'

const tenantId = '10000000-0000-4000-8000-000000000001'
const rowId = '30000000-0000-4000-8000-000000000001'
const email = 'second-key@example.test'
const defaults: ModuleEncryptionMap[] = [
  { entityId: 'auth:user', fields: [{ field: 'email', hashField: 'email_hash' }] },
]

function fixture(readKeys: string[]) {
  const executeQuery = jest.fn<Promise<{ rows: object[] }>, [CompiledQuery]>().mockResolvedValue({ rows: [] })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery }) as unknown as DatabaseConnection
  const db = new Kysely({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (database) => new PostgresIntrospector(database),
    },
  })
  const columns = ['id', 'tenant_id', 'email', 'email_hash']
  const meta = {
    className: 'User',
    tableName: 'users',
    primaryKeys: ['id'],
    properties: Object.fromEntries(columns.map((column) => [column, { fieldNames: [column] }])),
    props: columns.map((column) => ({ fieldNames: [column] })),
  }
  const em = {
    find: async () => [],
    getMetadata: () => ({ getAll: () => [meta] }),
    getKysely: () => db,
  } as unknown as EntityManager
  const encryption = {
    getReadDeks: jest.fn(async () => readKeys.map((key) => ({ tenantId, key, fetchedAt: Date.now() }))),
    getLookupHashRules: jest.fn(async () => []),
  }
  return { em, encryption, executeQuery }
}

describe('rehashLookupColumns with several read keys', () => {
  const originalEnv = { ...process.env }
  const currentKey = generateDek()
  const otherKey = generateDek()
  let staleHash: string
  let sealedWithOtherKey: string

  beforeAll(() => {
    registerEntityIds({ auth: { user: 'auth:user' } })
  })

  beforeEach(() => {
    process.env.LOOKUP_HASH_PEPPER = 'original-test-pepper'
    delete process.env.LOOKUP_HASH_OLD_PEPPER
    staleHash = hashForLookup(email)
    sealedWithOtherKey = encryptWithAesGcm(email, otherKey).value
    process.env.LOOKUP_HASH_OLD_PEPPER = 'original-test-pepper'
    process.env.LOOKUP_HASH_PEPPER = 'replacement-test-pepper'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('rehashes through a replacement encryption service that only implements getDek', async () => {
    const { em, encryption, executeQuery } = fixture([otherKey])
    executeQuery
      .mockResolvedValueOnce({ rows: [{ id: rowId, email: sealedWithOtherKey, email_hash: staleHash }] })
      .mockResolvedValueOnce({ rows: [{ id: rowId }] })
    const getDek = jest.fn(async () => ({ tenantId, key: otherKey, fetchedAt: Date.now() }))

    const result = await rehashLookupColumns(
      em,
      { getDek, getLookupHashRules: encryption.getLookupHashRules } as never,
      defaults,
      { tenantId, dryRun: false },
    )

    expect(result).toEqual({ scanned: 1, changed: 1 })
    expect(getDek).toHaveBeenCalledWith(tenantId)
  })

  it('rehashes a source that only the second read key opens', async () => {
    const { em, encryption, executeQuery } = fixture([currentKey, otherKey])
    executeQuery
      .mockResolvedValueOnce({ rows: [{ id: rowId, email: sealedWithOtherKey, email_hash: staleHash }] })
      .mockResolvedValueOnce({ rows: [{ id: rowId }] })

    const result = await rehashLookupColumns(em, encryption, defaults, { tenantId, dryRun: false })

    expect(result).toEqual({ scanned: 1, changed: 1 })
    expect(encryption.getReadDeks).toHaveBeenCalledWith(tenantId)
    const update = executeQuery.mock.calls[1]![0]
    expect(update.sql).toContain('update "users" set "email_hash" = $1')
    expect(update.parameters[0]).toBe(hashForLookup(email))
    expect(update.parameters[0]).not.toBe(staleHash)
  })

  it('fails without writing when no read key opens the source', async () => {
    const { em, encryption, executeQuery } = fixture([currentKey, generateDek()])
    executeQuery.mockResolvedValueOnce({ rows: [{ id: rowId, email: sealedWithOtherKey, email_hash: staleHash }] })

    await expect(rehashLookupColumns(em, encryption, defaults, { tenantId, dryRun: false }))
      .rejects.toThrow('Cannot decrypt auth:user.email during lookup rehashing')
    expect(executeQuery).toHaveBeenCalledTimes(1)
  })
})
