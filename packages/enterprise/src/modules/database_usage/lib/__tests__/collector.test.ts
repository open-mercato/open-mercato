import { Client } from 'pg'
import { PostgreSqlPlatform, type EntityManager } from '@mikro-orm/postgresql'
import { collectDatabaseUsageSnapshot } from '../collector'
import { buildOpaqueEntityId, type DatabaseUsageInventory } from '../inventory'

function createMockEmFromPgClient(client: Client): EntityManager {
  const platform = new PostgreSqlPlatform()
  const execute = async <T>(sql: string, params: unknown[] = []): Promise<T> => {
    // Format through MikroORM's exact PostgreSqlPlatform.formatQuery so any
    // parameter-binding incompatibility is caught immediately in tests.
    const formatted = params.length > 0 ? platform.formatQuery(sql, params) : sql
    const res = await client.query(formatted)
    return res.rows as T
  }
  const txEm = { execute } as unknown as EntityManager
  return {
    fork: () => ({
      transactional: async <T>(fn: (em: EntityManager) => Promise<T>): Promise<T> => {
        await client.query('BEGIN')
        try {
          const result = await fn(txEm)
          await client.query('COMMIT')
          return result
        } catch (err) {
          await client.query('ROLLBACK')
          throw err
        }
      },
    }),
  } as unknown as EntityManager
}

describe('collectDatabaseUsageSnapshot (unit)', () => {
  it('enforces read-only, statement_timeout, and lock_timeout and folds partition leaves once', async () => {
    const executedSql: string[] = []
    const txEm = {
      execute: jest.fn(async (sql: string) => {
        executedSql.push(sql)
        if (sql.includes('pg_database_size')) {
          return [{ db_name: 'mercato', db_oid: '16384', database_bytes: '10485760' }]
        }
        if (sql.includes('jsonb_to_recordset')) {
          return [
            { schema_name: 'public', rel_name: 'events', oid: 500, relkind: 'p', relpersistence: 'p' },
            { schema_name: 'public', rel_name: 'items', oid: 600, relkind: 'r', relpersistence: 'p' },
            { schema_name: 'public', rel_name: 'items_view', oid: 700, relkind: 'v', relpersistence: 'p' },
          ]
        }
        if (sql.includes('WITH RECURSIVE tree')) {
          return [
            {
              root_oid: 500,
              leaf_oid: 501,
              is_partition_child: true,
              table_bytes: '4096',
              index_bytes: '1024',
              total_bytes: '5120',
              n_live_tup: '100',
              n_tup_ins: '100',
              last_analyze: '2026-11-30T00:00:00Z',
              last_autoanalyze: null,
              reltuples: 100,
            },
            {
              root_oid: 500,
              leaf_oid: 502,
              is_partition_child: true,
              table_bytes: '8192',
              index_bytes: '2048',
              total_bytes: '10240',
              n_live_tup: null,
              n_tup_ins: null,
              last_analyze: null,
              last_autoanalyze: null,
              reltuples: -1,
            },
            {
              root_oid: 600,
              leaf_oid: 600,
              is_partition_child: false,
              table_bytes: '16384',
              index_bytes: '8192',
              total_bytes: '24576',
              n_live_tup: '0',
              n_tup_ins: '0',
              last_analyze: null,
              last_autoanalyze: null,
              reltuples: 55,
            },
          ]
        }
        return []
      }),
    } as unknown as EntityManager

    const em = {
      fork: () => ({
        transactional: async <T>(fn: (inner: EntityManager) => Promise<T>) => fn(txEm),
      }),
    } as unknown as EntityManager

    const inventory: DatabaseUsageInventory = {
      fingerprint: 'fp-unit',
      enabledModuleCount: 2,
      ambiguousOwnershipCount: 0,
      unsupportedRelationCount: 0,
      rollingOwnershipFallback: false,
      relations: [
        {
          id: buildOpaqueEntityId('events.Event@public.events'),
          canonicalId: 'events.Event@public.events',
          entityName: 'events.Event',
          displayLabel: 'Event',
          moduleId: 'events',
          moduleLabel: 'Events',
          ownerClaims: ['events'],
          aliases: [],
          schemaName: 'public',
          tableName: 'events',
          qualifiedName: 'public.events',
          source: 'package',
          hasAmbiguousOwnership: false,
        },
        {
          id: buildOpaqueEntityId('catalog.Item@public.items'),
          canonicalId: 'catalog.Item@public.items',
          entityName: 'catalog.Item',
          displayLabel: 'Item',
          moduleId: 'catalog',
          moduleLabel: 'Catalog',
          ownerClaims: ['catalog'],
          aliases: [],
          schemaName: 'public',
          tableName: 'items',
          qualifiedName: 'public.items',
          source: 'package',
          hasAmbiguousOwnership: false,
        },
        {
          id: buildOpaqueEntityId('catalog.ItemView@public.items_view'),
          canonicalId: 'catalog.ItemView@public.items_view',
          entityName: 'catalog.ItemView',
          displayLabel: 'Item View',
          moduleId: 'catalog',
          moduleLabel: 'Catalog',
          ownerClaims: ['catalog'],
          aliases: [],
          schemaName: 'public',
          tableName: 'items_view',
          qualifiedName: 'public.items_view',
          source: 'package',
          hasAmbiguousOwnership: false,
        },
        {
          id: buildOpaqueEntityId('catalog.Missing@public.missing_table'),
          canonicalId: 'catalog.Missing@public.missing_table',
          entityName: 'catalog.Missing',
          displayLabel: 'Missing',
          moduleId: 'catalog',
          moduleLabel: 'Catalog',
          ownerClaims: ['catalog'],
          aliases: [],
          schemaName: 'public',
          tableName: 'missing_table',
          qualifiedName: 'public.missing_table',
          source: 'package',
          hasAmbiguousOwnership: false,
        },
      ],
    }

    const snapshot = await collectDatabaseUsageSnapshot({ em, inventory })

    expect(executedSql[0]).toBe('SET LOCAL transaction_read_only = on')
    expect(executedSql[1]).toBe("SET LOCAL statement_timeout = '2000ms'")
    expect(executedSql[2]).toBe("SET LOCAL lock_timeout = '500ms'")
    expect(snapshot.databaseBytes).toBe('10485760')
    expect(snapshot.trackedBytes).toBe(String(5120 + 10240 + 24576))
    expect(snapshot.coverage.status).toBe('partial')
    expect(snapshot.coverage.missingRelationCount).toBe(1)
    expect(snapshot.coverage.unsupportedRelationCount).toBe(1)

    const eventEntity = snapshot.entities.find((e) => e.tableName === 'events')
    expect(eventEntity?.isPartitioned).toBe(true)
    expect(eventEntity?.partitionCount).toBe(2)
    expect(eventEntity?.totalBytes).toBe('15360')
    expect(eventEntity?.estimatedRows).toBe('100')
    expect(eventEntity?.estimateQuality).toBe('partial')

    const itemEntity = snapshot.entities.find((e) => e.tableName === 'items')
    expect(itemEntity?.totalBytes).toBe('24576')
    expect(itemEntity?.estimatedRows).toBe('55')
    expect(itemEntity?.estimateQuality).toBe('catalog_fallback')
  })

  it('marks truncatedAtCap when physical leaf nodes exceed the configured cap', async () => {
    const txEm = {
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('pg_database_size')) {
          return [{ db_name: 'mercato', db_oid: '16384', database_bytes: '99999' }]
        }
        if (sql.includes('jsonb_to_recordset')) {
          return [{ schema_name: 'public', rel_name: 'big_part', oid: 500, relkind: 'p', relpersistence: 'p' }]
        }
        if (sql.includes('WITH RECURSIVE tree')) {
          return [1, 2, 3].map((leaf) => ({
            root_oid: 500,
            leaf_oid: 500 + leaf,
            is_partition_child: true,
            table_bytes: '100',
            index_bytes: '50',
            total_bytes: '150',
            n_live_tup: '10',
            n_tup_ins: '10',
            last_analyze: '2026-11-30T00:00:00Z',
            last_autoanalyze: null,
            reltuples: 10,
          }))
        }
        return []
      }),
    } as unknown as EntityManager
    const em = {
      fork: () => ({
        transactional: async <T>(fn: (inner: EntityManager) => Promise<T>) => fn(txEm),
      }),
    } as unknown as EntityManager

    const inventory: DatabaseUsageInventory = {
      fingerprint: 'fp-cap',
      enabledModuleCount: 1,
      ambiguousOwnershipCount: 0,
      unsupportedRelationCount: 0,
      rollingOwnershipFallback: false,
      relations: [
        {
          id: buildOpaqueEntityId('mod.BigPart@public.big_part'),
          canonicalId: 'mod.BigPart@public.big_part',
          entityName: 'mod.BigPart',
          displayLabel: 'Big Part',
          moduleId: 'mod',
          moduleLabel: 'Mod',
          ownerClaims: ['mod'],
          aliases: [],
          schemaName: 'public',
          tableName: 'big_part',
          qualifiedName: 'public.big_part',
          source: 'package',
          hasAmbiguousOwnership: false,
        },
      ],
    }

    const snapshot = await collectDatabaseUsageSnapshot({
      em,
      inventory,
      options: { physicalNodeCap: 2 },
    })

    expect(snapshot.coverage.truncatedAtCap).toBe(true)
    expect(snapshot.coverage.physicalNodeCount).toBe(2)
    expect(snapshot.coverage.status).toBe('partial')
  })

  it('prefers valid reltuples over partial post-restart n_live_tup when unanalyzed', async () => {
    const txEm = {
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('pg_database_size')) {
          return [{ db_name: 'mercato', db_oid: '16384', database_bytes: '50000000' }]
        }
        if (sql.includes('jsonb_to_recordset')) {
          return [
            { schema_name: 'public', rel_name: 'entity_indexes', oid: 801, relkind: 'r', relpersistence: 'p' },
            { schema_name: 'public', rel_name: 'analyzed_manual', oid: 802, relkind: 'r', relpersistence: 'p' },
            { schema_name: 'public', rel_name: 'analyzed_auto', oid: 803, relkind: 'r', relpersistence: 'p' },
            { schema_name: 'public', rel_name: 'action_logs', oid: 804, relkind: 'r', relpersistence: 'p' },
            { schema_name: 'public', rel_name: 'fresh_inserts', oid: 805, relkind: 'r', relpersistence: 'p' },
          ]
        }
        if (sql.includes('WITH RECURSIVE tree')) {
          return [
            {
              root_oid: 801,
              leaf_oid: 801,
              is_partition_child: false,
              table_bytes: '18874368',
              index_bytes: '0',
              total_bytes: '18874368',
              n_live_tup: '1',
              n_tup_ins: '1',
              last_analyze: null,
              last_autoanalyze: null,
              reltuples: 10410,
            },
            {
              root_oid: 802,
              leaf_oid: 802,
              is_partition_child: false,
              table_bytes: '16384',
              index_bytes: '0',
              total_bytes: '16384',
              n_live_tup: '250',
              n_tup_ins: '300',
              last_analyze: '2026-12-25T10:00:00Z',
              last_autoanalyze: null,
              reltuples: 180,
            },
            {
              root_oid: 803,
              leaf_oid: 803,
              is_partition_child: false,
              table_bytes: '16384',
              index_bytes: '0',
              total_bytes: '16384',
              n_live_tup: '0',
              n_tup_ins: '50',
              last_analyze: null,
              last_autoanalyze: '2026-12-25T11:00:00Z',
              reltuples: 50,
            },
            {
              root_oid: 804,
              leaf_oid: 804,
              is_partition_child: false,
              table_bytes: '655360',
              index_bytes: '0',
              total_bytes: '655360',
              n_live_tup: '0',
              n_tup_ins: '0',
              last_analyze: null,
              last_autoanalyze: null,
              reltuples: -1,
            },
            {
              root_oid: 805,
              leaf_oid: 805,
              is_partition_child: false,
              table_bytes: '8192',
              index_bytes: '0',
              total_bytes: '8192',
              n_live_tup: '42',
              n_tup_ins: '42',
              last_analyze: null,
              last_autoanalyze: null,
              reltuples: -1,
            },
          ]
        }
        return []
      }),
    } as unknown as EntityManager

    const em = {
      fork: () => ({
        transactional: async <T>(fn: (inner: EntityManager) => Promise<T>) => fn(txEm),
      }),
    } as unknown as EntityManager

    const makeSpec = (tableName: string) => ({
      id: buildOpaqueEntityId(`mod.${tableName}@public.${tableName}`),
      canonicalId: `mod.${tableName}@public.${tableName}`,
      entityName: `mod.${tableName}`,
      displayLabel: tableName,
      moduleId: 'mod',
      moduleLabel: 'Mod',
      ownerClaims: ['mod'],
      aliases: [],
      schemaName: 'public',
      tableName,
      qualifiedName: `public.${tableName}`,
      source: 'package' as const,
      hasAmbiguousOwnership: false,
    })

    const inventory: DatabaseUsageInventory = {
      fingerprint: 'fp-unanalyzed',
      enabledModuleCount: 1,
      ambiguousOwnershipCount: 0,
      unsupportedRelationCount: 0,
      rollingOwnershipFallback: false,
      relations: [
        makeSpec('entity_indexes'),
        makeSpec('analyzed_manual'),
        makeSpec('analyzed_auto'),
        makeSpec('action_logs'),
        makeSpec('fresh_inserts'),
      ],
    }

    const snapshot = await collectDatabaseUsageSnapshot({ em, inventory })

    const entityIndexes = snapshot.entities.find((e) => e.tableName === 'entity_indexes')
    expect(entityIndexes?.estimatedRows).toBe('10410')
    expect(entityIndexes?.estimateQuality).toBe('catalog_fallback')

    const analyzedManual = snapshot.entities.find((e) => e.tableName === 'analyzed_manual')
    expect(analyzedManual?.estimatedRows).toBe('250')
    expect(analyzedManual?.estimateQuality).toBe('live_stats')

    const analyzedAuto = snapshot.entities.find((e) => e.tableName === 'analyzed_auto')
    expect(analyzedAuto?.estimatedRows).toBe('0')
    expect(analyzedAuto?.estimateQuality).toBe('live_stats')

    const actionLogs = snapshot.entities.find((e) => e.tableName === 'action_logs')
    expect(actionLogs?.estimatedRows).toBeNull()
    expect(actionLogs?.estimateQuality).toBe('unknown')

    const freshInserts = snapshot.entities.find((e) => e.tableName === 'fresh_inserts')
    expect(freshInserts?.estimatedRows).toBe('42')
    expect(freshInserts?.estimateQuality).toBe('live_stats')
  })
})

const testDbUrl = process.env.DATABASE_USAGE_TEST_DB_URL || process.env.DATABASE_URL
const describePg = testDbUrl ? describe : describe.skip

describePg('collectDatabaseUsageSnapshot (live PostgreSQL)', () => {
  let client: Client
  const schemaA = `db_usage_test_a_${Date.now()}`
  const schemaB = `db_usage_test_b_${Date.now()}`

  beforeAll(async () => {
    client = new Client({ connectionString: testDbUrl })
    await client.connect()
    await client.query(`CREATE SCHEMA "${schemaA}"`)
    await client.query(`CREATE SCHEMA "${schemaB}"`)

    await client.query(`CREATE TABLE "${schemaA}".widgets (id serial primary key, payload text)`)
    await client.query(`INSERT INTO "${schemaA}".widgets (payload) SELECT repeat('x', 200) FROM generate_series(1, 50)`)
    await client.query(`ANALYZE "${schemaA}".widgets`)

    // Same table name in a distinct schema
    await client.query(`CREATE TABLE "${schemaB}".widgets (id serial primary key, payload text)`)
    await client.query(`INSERT INTO "${schemaB}".widgets (payload) SELECT repeat('y', 100) FROM generate_series(1, 10)`)
    await client.query(`ANALYZE "${schemaB}".widgets`)

    // Partitioned table with two physical leaves
    await client.query(`CREATE TABLE "${schemaA}".events (id int not null, bucket int not null, body text) PARTITION BY LIST (bucket)`)
    await client.query(`CREATE TABLE "${schemaA}".events_p1 PARTITION OF "${schemaA}".events FOR VALUES IN (1)`)
    await client.query(`CREATE TABLE "${schemaA}".events_p2 PARTITION OF "${schemaA}".events FOR VALUES IN (2)`)
    await client.query(`INSERT INTO "${schemaA}".events (id, bucket, body) SELECT g, 1, repeat('a', 150) FROM generate_series(1, 20) g`)
    await client.query(`INSERT INTO "${schemaA}".events (id, bucket, body) SELECT g, 2, repeat('b', 150) FROM generate_series(1, 30) g`)
    await client.query(`ANALYZE "${schemaA}".events_p1`)
    await client.query(`ANALYZE "${schemaA}".events_p2`)

    // View (unsupported)
    await client.query(`CREATE VIEW "${schemaA}".widgets_view AS SELECT id FROM "${schemaA}".widgets`)
  })

  afterAll(async () => {
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS "${schemaA}" CASCADE`)
      await client.query(`DROP SCHEMA IF EXISTS "${schemaB}" CASCADE`)
      await client.end()
    }
  })

  it('matches exact PostgreSQL size functions, separates distinct schemas, and folds partitions once', async () => {
    const em = createMockEmFromPgClient(client)
    const inventory: DatabaseUsageInventory = {
      fingerprint: 'fp-live-pg',
      enabledModuleCount: 2,
      ambiguousOwnershipCount: 0,
      unsupportedRelationCount: 0,
      rollingOwnershipFallback: false,
      relations: [
        {
          id: buildOpaqueEntityId(`mod_a.Widget@${schemaA}.widgets`),
          canonicalId: `mod_a.Widget@${schemaA}.widgets`,
          entityName: 'mod_a.Widget',
          displayLabel: 'Widget A',
          moduleId: 'mod_a',
          moduleLabel: 'Mod A',
          ownerClaims: ['mod_a'],
          aliases: [],
          schemaName: schemaA,
          tableName: 'widgets',
          qualifiedName: `${schemaA}.widgets`,
          source: 'package',
          hasAmbiguousOwnership: false,
        },
        {
          id: buildOpaqueEntityId(`mod_b.Widget@${schemaB}.widgets`),
          canonicalId: `mod_b.Widget@${schemaB}.widgets`,
          entityName: 'mod_b.Widget',
          displayLabel: 'Widget B',
          moduleId: 'mod_b',
          moduleLabel: 'Mod B',
          ownerClaims: ['mod_b'],
          aliases: [],
          schemaName: schemaB,
          tableName: 'widgets',
          qualifiedName: `${schemaB}.widgets`,
          source: 'app',
          hasAmbiguousOwnership: false,
        },
        {
          id: buildOpaqueEntityId(`mod_a.Event@${schemaA}.events`),
          canonicalId: `mod_a.Event@${schemaA}.events`,
          entityName: 'mod_a.Event',
          displayLabel: 'Event',
          moduleId: 'mod_a',
          moduleLabel: 'Mod A',
          ownerClaims: ['mod_a'],
          aliases: [],
          schemaName: schemaA,
          tableName: 'events',
          qualifiedName: `${schemaA}.events`,
          source: 'package',
          hasAmbiguousOwnership: false,
        },
        {
          id: buildOpaqueEntityId(`mod_a.WidgetView@${schemaA}.widgets_view`),
          canonicalId: `mod_a.WidgetView@${schemaA}.widgets_view`,
          entityName: 'mod_a.WidgetView',
          displayLabel: 'Widget View',
          moduleId: 'mod_a',
          moduleLabel: 'Mod A',
          ownerClaims: ['mod_a'],
          aliases: [],
          schemaName: schemaA,
          tableName: 'widgets_view',
          qualifiedName: `${schemaA}.widgets_view`,
          source: 'package',
          hasAmbiguousOwnership: false,
        },
      ],
    }

    const snapshot = await collectDatabaseUsageSnapshot({ em, inventory })

    const exact = await client.query<{
      w_a: string
      w_b: string
      p1: string
      p2: string
    }>(
      `SELECT
         pg_total_relation_size($1::regclass)::text AS w_a,
         pg_total_relation_size($2::regclass)::text AS w_b,
         pg_total_relation_size($3::regclass)::text AS p1,
         pg_total_relation_size($4::regclass)::text AS p2`,
      [`"${schemaA}".widgets`, `"${schemaB}".widgets`, `"${schemaA}".events_p1`, `"${schemaA}".events_p2`],
    )

    const widgetA = snapshot.entities.find((e) => e.qualifiedName === `${schemaA}.widgets`)
    const widgetB = snapshot.entities.find((e) => e.qualifiedName === `${schemaB}.widgets`)
    const events = snapshot.entities.find((e) => e.qualifiedName === `${schemaA}.events`)

    expect(widgetA?.totalBytes).toBe(exact.rows[0].w_a)
    expect(widgetB?.totalBytes).toBe(exact.rows[0].w_b)
    expect(events?.isPartitioned).toBe(true)
    expect(events?.partitionCount).toBe(2)
    expect(events?.totalBytes).toBe((BigInt(exact.rows[0].p1) + BigInt(exact.rows[0].p2)).toString())
    expect(snapshot.trackedBytes).toBe(
      (
        BigInt(exact.rows[0].w_a)
        + BigInt(exact.rows[0].w_b)
        + BigInt(exact.rows[0].p1)
        + BigInt(exact.rows[0].p2)
      ).toString(),
    )
    expect(snapshot.coverage.unsupportedRelationCount).toBe(1)
    expect(snapshot.coverage.physicalNodeCount).toBe(4)
  })
})
