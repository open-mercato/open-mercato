import { reindexEntity, type ReindexJobOptions } from '../lib/reindexer'
import { upsertIndexBatch, type UpsertIndexBatchResult } from '../lib/batch'
import {
  applyCoverageAdjustments,
  deleteScopedCoverageForEntity,
  refreshCoverageSnapshot,
  writeCoverageCounts,
} from '../lib/coverage'
import { finalizeJob, prepareJob, updateJobProgress } from '../lib/jobs'
import { purgeOrphans, retireScopedCatalogueRows } from '../lib/stale'
import { registerTenantGlobalEntityTypes, resetTenantGlobalEntityTypes } from '../lib/tenant-global'

jest.mock('../lib/batch', () => {
  const actual = jest.requireActual('../lib/batch')
  return { ...actual, upsertIndexBatch: jest.fn() }
})

jest.mock('../lib/coverage', () => ({
  applyCoverageAdjustments: jest.fn(async () => undefined),
  refreshCoverageSnapshot: jest.fn(async () => undefined),
  writeCoverageCounts: jest.fn(async () => undefined),
  deleteScopedCoverageForEntity: jest.fn(async () => undefined),
}))

jest.mock('../lib/jobs', () => ({
  prepareJob: jest.fn(async () => undefined),
  updateJobProgress: jest.fn(async () => undefined),
  finalizeJob: jest.fn(async () => undefined),
}))

jest.mock('../lib/stale', () => ({
  purgeOrphans: jest.fn(async () => undefined),
  retireScopedCatalogueRows: jest.fn(async () => undefined),
}))

/**
 * Where a tenant-scoped sweep FILES the rows of a declared platform-wide catalogue.
 *
 * `reindexer-tenant-scope-guard.test.ts` is the other half of the pair: it pins which
 * entity types a tenant-scoped sweep is allowed to touch at all. This file starts where
 * that one stops — the allowlisted type is swept, and the question is whose projection
 * it becomes.
 *
 * The answer is nobody's. The incremental path already files these rows under
 * `tenant_id = NULL`: `resolveQueryIndexRecordScope()` resolves a source table with
 * neither scope column to `kind: 'global'` and *requires* an explicitly null tenant and
 * organization (see `upsert-one-global-scope.test.ts`). The sweep used to disagree and
 * stamp the caller's tenant, and because `entity_indexes` is unique on
 * (entity_type, entity_id, organization_id_coalesced) — with no organization_id on these
 * tables either — there is exactly one row per record for the two writers to fight over.
 * The last tenant to reindex won it, and every other tenant's search hits lost their
 * presenter.
 *
 * What must NOT move is the job scope: it records who asked for the sweep, and two
 * tenants reindexing the catalogue have to remain two jobs rather than one blocking the
 * other behind the active-job guard.
 */

const mockUpsertIndexBatch = upsertIndexBatch as jest.MockedFunction<typeof upsertIndexBatch>
const mockApplyCoverageAdjustments = applyCoverageAdjustments as jest.MockedFunction<typeof applyCoverageAdjustments>
const mockRefreshCoverageSnapshot = refreshCoverageSnapshot as jest.MockedFunction<typeof refreshCoverageSnapshot>
const mockWriteCoverageCounts = writeCoverageCounts as jest.MockedFunction<typeof writeCoverageCounts>
const mockPrepareJob = prepareJob as jest.MockedFunction<typeof prepareJob>
const mockFinalizeJob = finalizeJob as jest.MockedFunction<typeof finalizeJob>
const mockPurgeOrphans = purgeOrphans as jest.MockedFunction<typeof purgeOrphans>
const mockRetireScopedCatalogueRows = retireScopedCatalogueRows as jest.MockedFunction<typeof retireScopedCatalogueRows>
const mockDeleteScopedCoverageForEntity = deleteScopedCoverageForEntity as jest.MockedFunction<typeof deleteScopedCoverageForEntity>

const TENANT = '0e40f2bf-a7ab-465c-8040-20abbd8ad398'
/**
 * The value the reachable path actually supplies. `/api/query_index/reindex` REJECTS a
 * request without `auth.orgId` and then puts it on the payload, which the subscriber passes
 * straight into `reindexEntity` - so `organizationId: null` is the one input a real reindex
 * never sends, and it is the input on which `scopeOverrides.orgId` is already unset.
 */
const ORG = 'b7c1c0f0-3d2b-4a91-9a4a-2f3f0a1b2c3d'
const CATALOGUE = 'feature_toggles:feature_toggle'
const SCOPED = 'example:todo'

/** `feature_toggles`: a shared catalogue with neither scope column. */
const TENANT_LESS_COLUMNS = ['id', 'code', 'description', 'default_value', 'created_at']
const TENANT_SCOPED_COLUMNS = ['id', 'tenant_id', 'organization_id', 'deleted_at']

function batchResult(partial: Partial<UpsertIndexBatchResult>): UpsertIndexBatchResult {
  return { attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0, ...partial }
}

/**
 * Fake Kysely for the reindex loop: answers the column probe, serves one page of records
 * and then an empty page, and records every DELETE it is asked to build so the pre-sweep
 * purge can be inspected.
 */
function createFakeDb(table: string, columns: string[], rows: Array<{ id: string }>) {
  const pages = [rows, []]
  const deletes: Array<{ table: string; predicates: string[] }> = []

  const chainFor = (target: string): any => {
    let isPageQuery = false
    const selected: string[] = []
    const chain: any = {
      select: (columnsArg: unknown) => {
        for (const column of Array.isArray(columnsArg) ? columnsArg : [columnsArg]) selected.push(String(column))
        return chain
      },
      selectAll: () => { isPageQuery = true; return chain },
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      groupBy: () => chain,
      set: () => chain,
      execute: async () => {
        if (target === 'information_schema.columns') return columns.map((column_name) => ({ column_name }))
        if (target.startsWith(table)) return pages.shift() ?? []
        return []
      },
      executeTakeFirst: async () => {
        if (target.startsWith(table) && !isPageQuery) return { count: rows.length }
        // Two different queries hit `entity_index_jobs`: the active-job guard, which
        // must find nothing, and the started-at lookup, which must. They are told
        // apart by the column each one selects.
        if (target === 'entity_index_jobs') {
          return selected.some((column) => column.includes('started_at'))
            ? { started_at: new Date('2026-08-01T00:00:00Z') }
            : undefined
        }
        return undefined
      },
    }
    return chain
  }

  const deleteChainFor = (target: string): any => {
    const record = { table: target, predicates: [] as string[] }
    deletes.push(record)
    const chain: any = {
      where: (arg: unknown) => {
        // The tenant/organization predicates are raw `is not distinct from` fragments;
        // kysely's RawBuilder keeps its parameters on the compiled node, so the bound
        // values are read back rather than the SQL text.
        const parameters = (arg as { toOperationNode?: () => unknown })?.toOperationNode
          ? JSON.stringify((arg as { toOperationNode: () => unknown }).toOperationNode())
          : String(arg)
        record.predicates.push(parameters)
        return chain
      },
      execute: async () => undefined,
    }
    return chain
  }

  const db: any = {
    selectFrom: (target: unknown) => chainFor(String(target)),
    insertInto: (target: unknown) => chainFor(String(target)),
    updateTable: (target: unknown) => chainFor(String(target)),
    deleteFrom: (target: unknown) => deleteChainFor(String(target)),
  }
  return { db, deletes }
}

function makeEm(entityType: string, table: string, columns: string[], rows: Array<{ id: string }>) {
  const { db, deletes } = createFakeDb(table, columns, rows)
  const em: any = {
    getKysely: () => db,
    // Every entity type below resolves to a table named after its class, so the real
    // `resolveRegisteredEntityTableName` runs instead of being mocked.
    getMetadata: () => ({
      find: () => ({ tableName: table }),
      getAll: () => [{ tableName: table }],
    }),
  }
  void entityType
  return { em, deletes }
}

/** The `scopeOverrides` argument `reindexEntity` hands to `upsertIndexBatch`. */
function stampedScope() {
  return mockUpsertIndexBatch.mock.calls[0]?.[3]
}

beforeEach(() => {
  jest.clearAllMocks()
  mockUpsertIndexBatch.mockResolvedValue(batchResult({ attempted: 1, written: 1 }))
  resetTenantGlobalEntityTypes()
})

afterAll(() => {
  resetTenantGlobalEntityTypes()
})

describe('a tenant-scoped sweep of a declared platform-wide catalogue', () => {
  it('files the projection under the null tenant instead of the caller\'s', async () => {
    const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

    await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: null })

    // No `tenantId` key at all. The sweep goes through `upsertIndexBatch`, where an absent
    // override falls back to the row's own `tenant_id` - `undefined -> null` for a
    // tenant-less table - so an absent override is the null stamp.
    expect(stampedScope()).toEqual({})
  })

  it('files it under the null tenant for a module-registered catalogue too', async () => {
    registerTenantGlobalEntityTypes('billing:plan')
    const { em } = makeEm('billing:plan', 'plans', TENANT_LESS_COLUMNS, [{ id: 'plan-1' }])

    await reindexEntity(em, { entityType: 'billing:plan', tenantId: TENANT, organizationId: null })

    expect(stampedScope()).toEqual({})
  })

  it('keeps the JOB under the caller\'s tenant, so concurrent sweeps stay separate jobs', async () => {
    const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

    await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: null })

    expect(mockPrepareJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entityType: CATALOGUE, tenantId: TENANT }),
      'reindexing',
      expect.anything(),
    )
    expect(mockFinalizeJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT }),
      expect.anything(),
    )
  })

  it('purges orphans under the null tenant, matching where the rows were written', async () => {
    // A purge that kept the caller's tenant would scan a scope this run never wrote to,
    // so a deleted catalogue row would keep its projection forever.
    const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

    await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: null })

    expect(mockPurgeOrphans).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entityType: CATALOGUE, tenantId: null }),
    )
  })

  it('accounts coverage against the null tenant, so indexed_count lands where the rows are', async () => {
    const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

    const result = await reindexEntity(em, {
      entityType: CATALOGUE,
      tenantId: TENANT,
      organizationId: null,
    })

    expect(mockApplyCoverageAdjustments).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ entityType: CATALOGUE, tenantId: null })],
    )
    expect(mockRefreshCoverageSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entityType: CATALOGUE, tenantId: null }),
    )
    expect(result.tenantScopes).toEqual([null])
  })

  it('reports the null tenant in the reset-coverage baseline as well', async () => {
    const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

    await reindexEntity(em, {
      entityType: CATALOGUE,
      tenantId: TENANT,
      organizationId: null,
      force: true,
      resetCoverage: true,
    })

    expect(mockWriteCoverageCounts).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entityType: CATALOGUE, tenantId: null }),
      expect.anything(),
    )
  })

  // A forced sweep deletes nothing before writing (D37): rows are removed only by the
  // post-write orphan sweep, which spares records the run failed to rewrite.
  it('leaves stale rows of a forced sweep to the orphan sweep under the null tenant', async () => {
    const { em, deletes } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

    await reindexEntity(em, {
      entityType: CATALOGUE,
      tenantId: TENANT,
      organizationId: null,
      force: true,
      resetCoverage: true,
    })

    expect(deletes.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
    expect(mockPurgeOrphans).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entityType: CATALOGUE, tenantId: null }),
    )
  })

  // Every case above passes `organizationId: null`, which is exactly the value that leaves
  // `scopeOverrides.orgId` unset - so they asserted the stamp was empty on the only input
  // where that was already true, while the reachable path always supplies a real
  // organization. These cases pass one.
  describe('with the organization the reachable path actually supplies', () => {
    it('files the projection under the null organization, not the caller\'s', async () => {
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: ORG })

      // Not `{ orgId: ORG }`: the tenant predicate was widened and the organization
      // predicate would have re-narrowed the same row to one organization, so the
      // catalogue would still not be findable by anyone else - and `(NULL, orgA)` /
      // `(NULL, orgB)` / `(NULL, NULL)` would be three rows for one record under
      // `entity_indexes`' (entity_type, entity_id, organization_id_coalesced) key.
      expect(stampedScope()).toEqual({})
    })

    it('purges orphans under the null organization too', async () => {
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: ORG })

      expect(mockPurgeOrphans).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ entityType: CATALOGUE, tenantId: null, organizationId: null }),
      )
    })

    it('accounts coverage against the null organization', async () => {
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      const result = await reindexEntity(em, {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
      })

      expect(mockApplyCoverageAdjustments).toHaveBeenCalledWith(
        expect.anything(),
        [expect.objectContaining({ tenantId: null, organizationId: null })],
      )
      expect(result.scopes).toEqual([{ tenantId: null, organizationId: null }])
    })

    it('leaves stale rows of a forced sweep to the orphan sweep under neither the caller\'s tenant nor organization', async () => {
      const { em, deletes } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
        force: true,
        resetCoverage: true,
      })

      expect(deletes.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
      expect(mockPurgeOrphans).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ entityType: CATALOGUE, tenantId: null, organizationId: null }),
      )
    })

    // `entity_indexes` is unique on (entity_type, entity_id, organization_id_coalesced), so the
    // rows earlier sweeps stamped with a caller's organization are other keys of the same
    // records: the upsert never rewrites them and the null-scoped purge never selects them.
    it('retires the rows earlier sweeps stamped with a caller scope, after writing the canonical ones', async () => {
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: ORG })

      expect(mockRetireScopedCatalogueRows).toHaveBeenCalledWith(
        expect.anything(),
        { entityType: CATALOGUE, partitionIndex: null, partitionCount: null, excludeRecordIds: [] },
      )
      expect(mockDeleteScopedCoverageForEntity).toHaveBeenCalledWith(expect.anything(), CATALOGUE)
      expect(mockUpsertIndexBatch.mock.invocationCallOrder[0])
        .toBeLessThan(mockRetireScopedCatalogueRows.mock.invocationCallOrder[0])
    })

    it('leaves the old row of a record this run failed to rebuild', async () => {
      mockUpsertIndexBatch.mockResolvedValueOnce(
        batchResult({ attempted: 2, written: 1, failedRecordIds: ['toggle-2'] }),
      )
      const { em } = makeEm(
        CATALOGUE,
        'feature_toggles',
        TENANT_LESS_COLUMNS,
        [{ id: 'toggle-1' }, { id: 'toggle-2' }],
      )

      await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: ORG }).catch(() => undefined)

      expect(mockRetireScopedCatalogueRows).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ excludeRecordIds: ['toggle-2'] }),
      )
    })

    it('retires each partition\'s own slice and resets coverage only once', async () => {
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
        partitionCount: 2,
        partitionIndex: 1,
      })

      expect(mockRetireScopedCatalogueRows).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ partitionIndex: 1, partitionCount: 2 }),
      )
      expect(mockDeleteScopedCoverageForEntity).not.toHaveBeenCalled()
    })

    // The vector consumers need a real tenant: `vector_upsert` returns before enqueueing
    // without one, and `vector_purge` returns at once. Nothing defines a shared vector, so
    // vector work stays filed under the caller even though the projection moved.
    it('dispatches vectorize_one under the caller\'s scope, not the projection\'s', async () => {
      const eventBus = { emitEvent: jest.fn(async () => undefined) }
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
        emitVectorizeEvents: true,
        eventBus,
      })

      expect(eventBus.emitEvent).toHaveBeenCalledWith('query_index.vectorize_one', {
        entityType: CATALOGUE,
        recordId: 'toggle-1',
        tenantId: TENANT,
        organizationId: ORG,
      })
    })

    it('queues the force vector purge and prunes vector orphans under the caller\'s scope', async () => {
      const eventBus = { emitEvent: jest.fn(async () => undefined) }
      const removeOrphans = jest.fn(async () => undefined)
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
        force: true,
        resetCoverage: true,
        emitVectorizeEvents: true,
        eventBus,
        vectorService: { removeOrphans } as unknown as ReindexJobOptions['vectorService'],
      })

      expect(eventBus.emitEvent).toHaveBeenCalledWith('query_index.vectorize_purge', {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
      })
      expect(removeOrphans).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: CATALOGUE, tenantId: TENANT, organizationId: ORG }),
      )
    })

    it('preserves vectors during a forced projection-only rebuild', async () => {
      const removeOrphans = jest.fn(async () => undefined)
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, {
        entityType: CATALOGUE,
        tenantId: TENANT,
        organizationId: ORG,
        force: true,
        skipVectorOrphanPrune: true,
        vectorService: { removeOrphans } as unknown as ReindexJobOptions['vectorService'],
      })

      expect(removeOrphans).not.toHaveBeenCalled()
    })

    it('keeps the JOB under the caller\'s organization, which records who ran it', async () => {
      const { em } = makeEm(CATALOGUE, 'feature_toggles', TENANT_LESS_COLUMNS, [{ id: 'toggle-1' }])

      await reindexEntity(em, { entityType: CATALOGUE, tenantId: TENANT, organizationId: ORG })

      expect(mockPrepareJob).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tenantId: TENANT, organizationId: ORG }),
        'reindexing',
        expect.anything(),
      )
    })
  })

  // `writesGlobalProjection` keys on BOTH scope columns being absent, matching
  // `loadQueryIndexRowScope()`. A declaration this module cannot honour fails closed and
  // says so, rather than silently taking the ordinary branch and stamping the caller.
  it('refuses a declared type whose table carries organization_id but not tenant_id', async () => {
    registerTenantGlobalEntityTypes('billing:org_plan')
    const { em } = makeEm(
      'billing:org_plan',
      'org_plans',
      ['id', 'organization_id', 'code'],
      [{ id: 'plan-1' }],
    )

    const result = await reindexEntity(em, {
      entityType: 'billing:org_plan',
      tenantId: TENANT,
      organizationId: ORG,
    })

    expect(result.refused).toBe('declared-global-but-org-scoped')
    expect(mockUpsertIndexBatch).not.toHaveBeenCalled()
  })
})

describe('an ordinary tenant-scoped entity is untouched', () => {
  it('still stamps the caller\'s tenant', async () => {
    const { em } = makeEm(SCOPED, 'todos', TENANT_SCOPED_COLUMNS, [{ id: 'todo-1' }])

    await reindexEntity(em, { entityType: SCOPED, tenantId: TENANT, organizationId: 'org-1' })

    expect(stampedScope()).toEqual({ tenantId: TENANT, orgId: 'org-1' })
  })

  it('still purges orphans under the caller\'s tenant', async () => {
    const { em } = makeEm(SCOPED, 'todos', TENANT_SCOPED_COLUMNS, [{ id: 'todo-1' }])

    await reindexEntity(em, { entityType: SCOPED, tenantId: TENANT, organizationId: 'org-1' })

    expect(mockPurgeOrphans).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT }),
    )
  })

  it('retires nothing, since only a declared catalogue has a canonical null scope', async () => {
    const { em } = makeEm(SCOPED, 'todos', TENANT_SCOPED_COLUMNS, [{ id: 'todo-1' }])

    await reindexEntity(em, { entityType: SCOPED, tenantId: TENANT, organizationId: 'org-1' })

    expect(mockRetireScopedCatalogueRows).not.toHaveBeenCalled()
    expect(mockDeleteScopedCoverageForEntity).not.toHaveBeenCalled()
  })

  it('is unaffected by a catalogue declaration for a different entity type', async () => {
    registerTenantGlobalEntityTypes(CATALOGUE)
    const { em } = makeEm(SCOPED, 'todos', TENANT_SCOPED_COLUMNS, [{ id: 'todo-1' }])

    await reindexEntity(em, { entityType: SCOPED, tenantId: TENANT, organizationId: 'org-1' })

    expect(stampedScope()).toEqual({ tenantId: TENANT, orgId: 'org-1' })
  })
})
