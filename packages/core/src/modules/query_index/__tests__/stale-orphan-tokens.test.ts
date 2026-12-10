/**
 * Pins the token half of the reindex orphan sweep (#6072). `purgeOrphans` used to delete
 * only `entity_indexes` rows, so every record a rebuild stopped covering kept a queryable
 * `search_tokens` row with no presenter, and token-only orphans from earlier runs survived
 * every later rebuild.
 *
 * The assertions read the SQL actually compiled against a PostgreSQL dialect, because the
 * things that can go wrong here are predicates, not call counts: a token sweep driven by
 * `created_at` instead of the anti-join would delete tokens for live records, and a scope
 * predicate that drifts from the projection sweep would cross an organization boundary.
 */
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { setSearchTokenStorageModeForTests, type SearchTokenStorageMode } from '@open-mercato/shared/lib/search/storageMode'
import { purgeOrphans, retireScopedCatalogueRows } from '../lib/stale'

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn(async () => undefined),
}))

const mockRecordIndexerError = recordIndexerError as jest.MockedFunction<typeof recordIndexerError>

const STARTED_AT = new Date('2026-09-01T00:00:00Z')

type Recorder = {
  db: Kysely<any>
  statements: CompiledQuery[]
  transactions: string[]
}

function makeDb(options?: {
  failOn?: RegExp
  tokensTableMissing?: boolean
  storageMode?: SearchTokenStorageMode
  responder?: (compiled: CompiledQuery) => Array<Record<string, unknown>> | undefined
}): Recorder {
  clearSearchTokenDictionaryCache()
  setSearchTokenStorageModeForTests(options?.storageMode ?? 'legacy_v1')
  const statements: CompiledQuery[] = []
  const transactions: string[] = []

  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiled: CompiledQuery) => {
            statements.push(compiled)
            if (options?.failOn?.test(compiled.sql)) throw new Error('[internal] token delete failed')
            const customRows = options?.responder?.(compiled)
            if (customRows !== undefined) {
              return { rows: customRows as R[], numAffectedRows: BigInt(0) }
            }
            if (compiled.sql.includes('information_schema')) {
              return { rows: (options?.tokensTableMissing ? [] : [{ one: 1 }]) as R[], numAffectedRows: BigInt(0) }
            }
            return { rows: [] as R[], numAffectedRows: BigInt(0) }
          },
          streamQuery: async function* () { /* not used */ },
        }),
        beginTransaction: async () => { transactions.push('begin') },
        commitTransaction: async () => { transactions.push('commit') },
        rollbackTransaction: async () => { transactions.push('rollback') },
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
      createIntrospector: (instance: Kysely<any>) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })

  return { db, statements, transactions }
}

const projectionDelete = (statements: CompiledQuery[]) =>
  statements.find((entry) => entry.sql.startsWith('delete from "entity_indexes"'))

const tokenDelete = (statements: CompiledQuery[]) =>
  statements.find((entry) => entry.sql.startsWith('delete from "search_tokens"'))

const BASE = {
  entityType: 'example:todo',
  partitionIndex: null,
  partitionCount: null,
  startedAt: STARTED_AT,
}

describe('purgeOrphans sweeps orphaned search tokens', () => {
  beforeEach(() => {
    mockRecordIndexerError.mockClear()
  })

  it('deletes orphan tokens after the projections, without wrapping the pair in a transaction', async () => {
    const { db, statements, transactions } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    expect(projectionDelete(statements)).toBeDefined()
    expect(tokenDelete(statements)).toBeDefined()
    // Order matters: the anti-join must see the projections already gone, otherwise a
    // record's own stale projection vouches for its own stale tokens. Visibility is all it
    // needs, and a committed delete is visible — so ordering, not a shared transaction,
    // is what carries the correctness here.
    expect(statements.indexOf(projectionDelete(statements)!))
      .toBeLessThan(statements.indexOf(tokenDelete(statements)!))
    expect(transactions).toEqual([])
  })

  // The whole point of the fix: a record is an orphan because its projection is gone, not
  // because its tokens are old. `replaceSearchTokensForBatch` skips unchanged records, so a
  // current record keeps tokens older than `startedAt` — sweeping on the timestamp alone
  // would make live records unfindable.
  it('keys the sweep on a surviving-projection anti-join, not on the timestamp alone', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    const sql = tokenDelete(statements)!.sql
    expect(sql).toContain('not exists')
    expect(sql).toContain('from entity_indexes')
    expect(sql).toContain('surviving.entity_id = "search_tokens"."entity_id"')
    expect(sql).toContain('surviving.tenant_id is not distinct from "search_tokens"."tenant_id"')
    expect(sql).toContain('surviving.organization_id is not distinct from "search_tokens"."organization_id"')
  })

  it('still bounds the sweep to tokens written before the run started', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    const token = tokenDelete(statements)!
    expect(token.sql).toContain('"created_at" <')
    expect(token.parameters).toEqual(expect.arrayContaining([STARTED_AT]))
  })

  // `is not distinct from` cannot serve as a btree index condition, so spelling the bound
  // scope constants that way would leave the delete with only the `entity_type` prefix of
  // `search_tokens_presence_idx` — the exact planner trap `shared/lib/search/availability.ts`
  // documents on this table (#4723). The anti-join keeps the null-safe form because it
  // compares columns, where no index-usable equivalent exists.
  it('mirrors the projection sweep scope with index-usable predicates', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    const token = tokenDelete(statements)!
    expect(token.sql).toMatch(/"tenant_id" = \$\d+/)
    expect(token.sql).toMatch(/"organization_id" = \$\d+/)
    expect(token.sql).not.toMatch(/\btenant_id is not distinct from \$\d+/)
    expect(token.sql).not.toMatch(/\borganization_id is not distinct from \$\d+/)
    expect(token.parameters).toEqual(expect.arrayContaining(['example:todo', 't1', 'o1']))
  })

  it('keeps the anti-join null-safe, where the columns rule out an index-usable form', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    const sql = tokenDelete(statements)!.sql
    expect(sql).toContain('surviving.tenant_id is not distinct from "search_tokens"."tenant_id"')
    expect(sql).toContain('surviving.organization_id is not distinct from "search_tokens"."organization_id"')
  })

  // An explicit `null` scope means "the global/unscoped rows"; an omitted scope means "every
  // scope". Collapsing the two would let a tenant-scoped run sweep another tenant's tokens.
  it('distinguishes an explicit null scope from an omitted one', async () => {
    const explicit = makeDb()
    await purgeOrphans(explicit.db, { ...BASE, tenantId: null, organizationId: null })
    const explicitToken = tokenDelete(explicit.statements)!
    expect(explicitToken.sql).toContain('"tenant_id" is null')
    expect(explicitToken.sql).toContain('"organization_id" is null')

    const omitted = makeDb()
    await purgeOrphans(omitted.db, { ...BASE })
    const omittedToken = tokenDelete(omitted.statements)!
    expect(omittedToken.sql).not.toContain('"tenant_id" is null')
    expect(omittedToken.sql).not.toContain('"organization_id" is null')
    expect(omittedToken.sql).not.toMatch(/"tenant_id" = \$\d+/)
    expect(omittedToken.sql).not.toMatch(/"organization_id" = \$\d+/)
  })

  it('restricts the sweep to the partition being rebuilt', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', partitionIndex: 3, partitionCount: 5 })

    const token = tokenDelete(statements)!
    expect(token.sql).toMatch(/mod\(abs\(hashtext\(entity_id::text\)::bigint\), \$\d+\) = \$\d+/)
    expect(token.parameters).toEqual(expect.arrayContaining([5, 3]))
  })

  it('leaves an unpartitioned sweep scope-wide', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1' })

    expect(tokenDelete(statements)!.sql).not.toContain('hashtext')
  })

  // A record the run failed to write has no fresh projection, so the anti-join would happily
  // strip its tokens — turning a write failure into an unsearchable record.
  it('preserves tokens for records excluded from the purge', async () => {
    const { db, statements } = makeDb()

    await purgeOrphans(db, { ...BASE, tenantId: 't1', excludeRecordIds: ['rec-1', 'rec-2'] })

    const token = tokenDelete(statements)!
    expect(token.sql).toContain('"entity_id" not in')
    expect(token.parameters).toEqual(expect.arrayContaining(['rec-1', 'rec-2']))
  })

  // `entity_indexes` ships in an earlier migration (Migration20251030150038) than
  // `search_tokens` (Migration20251212084132), so this code can legitimately run against a
  // database that has the projection table and not the token table. Sweeping unconditionally
  // there would throw 42P01 during every reindex of a rolling deploy.
  it('skips the token sweep when search_tokens does not exist, and still purges projections', async () => {
    const { db, statements } = makeDb({ tokensTableMissing: true })

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    expect(projectionDelete(statements)).toBeDefined()
    expect(tokenDelete(statements)).toBeUndefined()
    expect(mockRecordIndexerError).not.toHaveBeenCalled()
  })

  // The failure trade this sweep is allowed to make. `reindexer.ts` does not guard the
  // `purgeOrphans` call and marks the whole job failed on a throw, so a statement timeout on
  // a large token delete must not discard a rebuild whose projections all wrote. Leftover
  // orphan tokens are the pre-fix steady state and the next run sweeps them; a failed reindex
  // is not recoverable that cheaply. Same stance as `batch.ts` takes on failed token writes.
  it('keeps the projection purge and records the error when the token delete fails', async () => {
    const { db, statements } = makeDb({ failOn: /^delete from "search_tokens"/ })

    await expect(purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' }))
      .resolves.toBeUndefined()

    expect(projectionDelete(statements)).toBeDefined()
    expect(mockRecordIndexerError).toHaveBeenCalledTimes(1)
    expect(mockRecordIndexerError).toHaveBeenCalledWith(
      { db },
      expect.objectContaining({
        source: 'fulltext',
        handler: 'query_index:purge-orphans',
        entityType: 'example:todo',
        tenantId: 't1',
        organizationId: 'o1',
        error: expect.objectContaining({ message: '[internal] token delete failed' }),
      }),
    )
  })

  // A probe that throws (a permissions or connectivity blip on information_schema) must not
  // be able to fail a reindex either — it sits on the same non-fatal side of the boundary.
  it('does not fail the purge when the table probe itself throws', async () => {
    const { db, statements } = makeDb({ failOn: /information_schema/ })

    await expect(purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' }))
      .resolves.toBeUndefined()

    expect(projectionDelete(statements)).toBeDefined()
    expect(tokenDelete(statements)).toBeUndefined()
    expect(mockRecordIndexerError).toHaveBeenCalledTimes(1)
  })

  it('serializes search_tokens_v2 orphan deletes in legacy_v1_with_shadow with sorted advisory locks inside a transaction', async () => {
    const idHigh = '00000000-0000-4000-8000-00000000000b'
    const idLow = '00000000-0000-4000-8000-00000000000a'
    const { db, statements, transactions } = makeDb({
      storageMode: 'legacy_v1_with_shadow',
      responder: (compiled) => {
        if (compiled.sql.includes('from "search_token_entity_types"')) {
          return [{ id: 12, name: 'example:todo' }]
        }
        if (compiled.sql.startsWith('select distinct "entity_id" from "search_tokens_v2"')) {
          return [{ entity_id: idHigh }, { entity_id: idLow }]
        }
        return undefined
      },
    })

    await purgeOrphans(db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    expect(transactions).toEqual(['begin', 'commit'])
    const lockStatements = statements.filter((entry) => entry.sql.includes('pg_advisory_xact_lock'))
    expect(lockStatements).toHaveLength(1)
    expect(lockStatements[0]!.sql.toLowerCase()).toContain('order by 1 asc')
    expect(lockStatements[0]!.parameters[0]).toEqual([
      `om:st:example:todo:${idLow}`,
      `om:st:example:todo:${idHigh}`,
    ])
    const shadowDelete = statements.find((entry) => entry.sql.startsWith('delete from "search_tokens_v2"'))
    expect(shadowDelete).toBeDefined()
    expect(statements.indexOf(lockStatements[0]!)).toBeLessThan(statements.indexOf(shadowDelete!))
  })

  it('serializes search_tokens_v2 scoped-catalogue retirement deletes in legacy_v1_with_shadow with sorted advisory locks inside a transaction', async () => {
    const idHigh = '00000000-0000-4000-8000-000000000022'
    const idLow = '00000000-0000-4000-8000-000000000011'
    const { db, statements, transactions } = makeDb({
      storageMode: 'legacy_v1_with_shadow',
      responder: (compiled) => {
        if (compiled.sql.includes('from "search_token_entity_types"')) {
          return [{ id: 19, name: 'feature_toggles:feature_toggle' }]
        }
        if (compiled.sql.startsWith('select distinct "entity_id" from "search_tokens_v2"')) {
          return [{ entity_id: idHigh }, { entity_id: idLow }]
        }
        return undefined
      },
    })

    await retireScopedCatalogueRows(db, {
      entityType: 'feature_toggles:feature_toggle',
      partitionIndex: null,
      partitionCount: null,
    })

    expect(transactions).toEqual(['begin', 'commit'])
    const lockStatements = statements.filter((entry) => entry.sql.includes('pg_advisory_xact_lock'))
    expect(lockStatements).toHaveLength(1)
    expect(lockStatements[0]!.sql.toLowerCase()).toContain('order by 1 asc')
    expect(lockStatements[0]!.parameters[0]).toEqual([
      `om:st:feature_toggles:feature_toggle:${idLow}`,
      `om:st:feature_toggles:feature_toggle:${idHigh}`,
    ])
    const shadowDelete = statements.find((entry) => entry.sql.startsWith('delete from "search_tokens_v2"'))
    expect(shadowDelete).toBeDefined()
    expect(statements.indexOf(lockStatements[0]!)).toBeLessThan(statements.indexOf(shadowDelete!))
  })

  it('serializes compact_v2 orphan and scoped-catalogue deletes on search_tokens with canonical lowercase advisory locks', async () => {
    const idHigh = '00000000-0000-4000-8000-0000000000bb'
    const idLow = '00000000-0000-4000-8000-0000000000aa'
    const orphanRun = makeDb({
      storageMode: 'compact_v2',
      responder: (compiled) => {
        if (compiled.sql.includes('from "search_token_entity_types"')) {
          return [{ id: 21, name: 'example:todo' }]
        }
        if (compiled.sql.startsWith('select distinct "entity_id" from "search_tokens"')) {
          return [{ entity_id: idHigh.toUpperCase() }, { entity_id: idLow }]
        }
        return undefined
      },
    })

    await purgeOrphans(orphanRun.db, { ...BASE, tenantId: 't1', organizationId: 'o1' })

    expect(orphanRun.transactions).toEqual(['begin', 'commit'])
    const orphanLocks = orphanRun.statements.filter((entry) => entry.sql.includes('pg_advisory_xact_lock'))
    expect(orphanLocks).toHaveLength(1)
    expect(orphanLocks[0]!.sql.toLowerCase()).toContain('order by 1 asc')
    expect(orphanLocks[0]!.parameters[0]).toEqual([
      `om:st:example:todo:${idLow}`,
      `om:st:example:todo:${idHigh}`,
    ])
    const orphanDelete = orphanRun.statements.find((entry) => entry.sql.startsWith('delete from "search_tokens"'))
    expect(orphanDelete).toBeDefined()
    expect(orphanRun.statements.indexOf(orphanLocks[0]!)).toBeLessThan(orphanRun.statements.indexOf(orphanDelete!))

    const retireRun = makeDb({
      storageMode: 'compact_v2',
      responder: (compiled) => {
        if (compiled.sql.includes('from "search_token_entity_types"')) {
          return [{ id: 22, name: 'feature_toggles:feature_toggle' }]
        }
        if (compiled.sql.startsWith('select distinct "entity_id" from "search_tokens"')) {
          return [{ entity_id: idHigh.toUpperCase() }, { entity_id: idLow }]
        }
        return undefined
      },
    })

    await retireScopedCatalogueRows(retireRun.db, {
      entityType: 'feature_toggles:feature_toggle',
      partitionIndex: null,
      partitionCount: null,
    })

    expect(retireRun.transactions).toEqual(['begin', 'commit'])
    const retireLocks = retireRun.statements.filter((entry) => entry.sql.includes('pg_advisory_xact_lock'))
    expect(retireLocks).toHaveLength(1)
    expect(retireLocks[0]!.sql.toLowerCase()).toContain('order by 1 asc')
    expect(retireLocks[0]!.parameters[0]).toEqual([
      `om:st:feature_toggles:feature_toggle:${idLow}`,
      `om:st:feature_toggles:feature_toggle:${idHigh}`,
    ])
    const retireDelete = retireRun.statements.find((entry) => entry.sql.startsWith('delete from "search_tokens"'))
    expect(retireDelete).toBeDefined()
    expect(retireRun.statements.indexOf(retireLocks[0]!)).toBeLessThan(retireRun.statements.indexOf(retireDelete!))
  })
})
