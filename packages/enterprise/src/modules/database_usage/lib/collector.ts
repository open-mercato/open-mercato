import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AttributedRelationSpec, DatabaseUsageInventory } from './inventory'
import {
  DATABASE_USAGE_DEFAULT_LOCK_TIMEOUT_MS,
  DATABASE_USAGE_DEFAULT_PHYSICAL_NODE_CAP,
  DATABASE_USAGE_DEFAULT_STATEMENT_TIMEOUT_MS,
  type DatabaseUsageEntitySnapshot,
  type DatabaseUsageEstimateQuality,
  type DatabaseUsageSnapshot,
} from './types'

const logger = createLogger('database_usage').child({ component: 'collector' })

export interface CollectorOptions {
  statementTimeoutMs?: number
  lockTimeoutMs?: number
  physicalNodeCap?: number
  now?: () => Date
}

interface DatabaseHeaderRow {
  db_name: string
  db_oid: string | number
  database_bytes: string
}

interface CatalogRootRow {
  schema_name: string
  rel_name: string
  oid: string | number
  relkind: string
  relpersistence: string
}

interface PhysicalLeafMetricRow {
  root_oid: string | number
  leaf_oid: string | number
  is_partition_child: boolean
  table_bytes: string | null
  index_bytes: string | null
  total_bytes: string | null
  n_live_tup: string | null
  n_tup_ins: string | null
  last_analyze: string | null
  last_autoanalyze: string | null
  reltuples: string | number | null
}

function clampTimeoutMs(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), max)
}

function clampPhysicalCap(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return DATABASE_USAGE_DEFAULT_PHYSICAL_NODE_CAP
  }
  return Math.min(Math.floor(value), DATABASE_USAGE_DEFAULT_PHYSICAL_NODE_CAP)
}

function parseNonNegativeBigInt(raw: string | number | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return null
  try {
    return BigInt(text)
  } catch {
    return null
  }
}

const COLLECTOR_REPORTED_SYMBOL = Symbol.for('@open-mercato/enterprise/database-usage-collector-reported')

export function isCollectorAlreadyReportedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, COLLECTOR_REPORTED_SYMBOL) === true
}

function resolveLeafRowEstimate(row: PhysicalLeafMetricRow): {
  rows: bigint | null
  quality: DatabaseUsageEstimateQuality
} {
  const reltuplesNum = row.reltuples !== null && row.reltuples !== undefined ? Number(row.reltuples) : -1
  const hasValidReltuples = Number.isFinite(reltuplesNum) && reltuplesNum >= 0
  const nLive = parseNonNegativeBigInt(row.n_live_tup)
  const nIns = parseNonNegativeBigInt(row.n_tup_ins)
  const hasAnalyzeSignal = Boolean(row.last_analyze) || Boolean(row.last_autoanalyze)

  if (nLive !== null && hasAnalyzeSignal) {
    return { rows: nLive, quality: 'live_stats' }
  }
  if (hasValidReltuples) {
    return { rows: BigInt(Math.trunc(reltuplesNum)), quality: 'catalog_fallback' }
  }
  const hasLiveCounterActivity =
    (nLive !== null && nLive > 0n)
    || (nIns !== null && nIns > 0n)
  if (nLive !== null && hasLiveCounterActivity) {
    return { rows: nLive, quality: 'live_stats' }
  }
  return { rows: null, quality: 'unknown' }
}

function combineEstimateQualities(
  qualities: readonly DatabaseUsageEstimateQuality[],
): DatabaseUsageEstimateQuality {
  if (qualities.length === 0) return 'unknown'
  const unique = new Set(qualities)
  if (unique.size === 1) return qualities[0]
  if (unique.has('unknown') || unique.has('partial')) return 'partial'
  if (unique.has('catalog_fallback')) return 'catalog_fallback'
  return 'live_stats'
}

export function buildDeploymentIdentity(dbName: string, dbOid: string | number): string {
  return crypto
    .createHash('sha256')
    .update(`pg:${String(dbOid)}:${dbName}`)
    .digest('hex')
    .slice(0, 24)
}

/**
 * Collects PostgreSQL storage and row-estimate metrics for an inventory inside
 * an active transaction (or opens a bounded read-only transaction when called
 * with a non-transactional EntityManager).
 */
export async function collectDatabaseUsageSnapshot(params: {
  em: EntityManager
  inventory: DatabaseUsageInventory
  options?: CollectorOptions
  inExistingTransaction?: boolean
}): Promise<DatabaseUsageSnapshot> {
  const { em, inventory, options = {}, inExistingTransaction = false } = params
  const statementTimeoutMs = clampTimeoutMs(
    options.statementTimeoutMs,
    DATABASE_USAGE_DEFAULT_STATEMENT_TIMEOUT_MS,
    DATABASE_USAGE_DEFAULT_STATEMENT_TIMEOUT_MS,
  )
  const lockTimeoutMs = clampTimeoutMs(
    options.lockTimeoutMs,
    Math.min(DATABASE_USAGE_DEFAULT_LOCK_TIMEOUT_MS, Math.max(50, Math.floor(statementTimeoutMs / 2))),
    Math.max(50, statementTimeoutMs - 1),
  )
  const physicalNodeCap = clampPhysicalCap(options.physicalNodeCap)
  const now = options.now ?? (() => new Date())

  const executeInTx = async (txEm: EntityManager): Promise<DatabaseUsageSnapshot> => {
    // Enforce read-only transaction and strict statement/lock budgets.
    // Note: if already inside an advisory-lock transaction, transaction_read_only
    // is still safe because pg_try_advisory_xact_lock is permitted in read-only tx,
    // and SET LOCAL scopes strictly to this transaction.
    await txEm.execute('SET LOCAL transaction_read_only = on')
    await txEm.execute(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`)
    await txEm.execute(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`)

    const headerRows = await txEm.execute<DatabaseHeaderRow[]>(
      `SELECT
         current_database()::text AS db_name,
         d.oid::text AS db_oid,
         pg_database_size(current_database())::text AS database_bytes
       FROM pg_catalog.pg_database d
       WHERE d.datname = current_database()`,
    )
    const header = headerRows[0]
    if (!header) {
      throw new Error('Database size metadata could not be resolved')
    }

    const deploymentId = buildDeploymentIdentity(header.db_name, header.db_oid)
    const databaseBytes = parseNonNegativeBigInt(header.database_bytes) ?? 0n

    if (inventory.relations.length === 0) {
      return {
        version: 1,
        deploymentId,
        inventoryFingerprint: inventory.fingerprint,
        collectedAt: now().toISOString(),
        databaseBytes: databaseBytes.toString(),
        trackedBytes: '0',
        trackedEstimatedRows: '0',
        trackedEstimateQuality: 'live_stats',
        coverage: {
          status:
            inventory.unsupportedRelationCount > 0 || inventory.rollingOwnershipFallback
              ? 'partial'
              : 'complete',
          enabledModuleCount: inventory.enabledModuleCount,
          attributedEntityCount: 0,
          physicalNodeCount: 0,
          physicalNodeCap,
          truncatedAtCap: false,
          missingRelationCount: 0,
          ambiguousOwnershipCount: inventory.ambiguousOwnershipCount,
          unsupportedRelationCount: inventory.unsupportedRelationCount,
          unknownEstimateCount: 0,
          rollingOwnershipFallback: inventory.rollingOwnershipFallback,
        },
        entities: [],
        modules: [],
      }
    }

    const relationPairsJson = JSON.stringify(
      inventory.relations.map((rel) => ({
        schema_name: rel.schemaName,
        rel_name: rel.tableName,
      })),
    )

    const rootRows = await txEm.execute<CatalogRootRow[]>(
      `SELECT
         req.schema_name,
         req.rel_name,
         c.oid::bigint AS oid,
         c.relkind::text AS relkind,
         c.relpersistence::text AS relpersistence
       FROM jsonb_to_recordset(?::jsonb) AS req(schema_name text, rel_name text)
       JOIN pg_catalog.pg_namespace n ON n.nspname = req.schema_name
       JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = req.rel_name`,
      [relationPairsJson],
    )

    const rootByKey = new Map<string, CatalogRootRow>()
    for (const row of rootRows) {
      rootByKey.set(`${row.schema_name}\0${row.rel_name}`, row)
    }

    let missingRelationCount = 0
    let catalogUnsupportedCount = 0
    const eligibleRoots: Array<{ spec: AttributedRelationSpec; oid: number; isPartitioned: boolean }> = []
    const rootOidToSpecs = new Map<number, AttributedRelationSpec[]>()

    for (const spec of inventory.relations) {
      const matched = rootByKey.get(`${spec.schemaName}\0${spec.tableName}`)
      if (!matched) {
        missingRelationCount += 1
        continue
      }
      const isSupportedKind = matched.relkind === 'r' || matched.relkind === 'p'
      const isNonTemp = matched.relpersistence !== 't'
      if (!isSupportedKind || !isNonTemp) {
        catalogUnsupportedCount += 1
        continue
      }
      const oid = Number(matched.oid)
      if (!Number.isFinite(oid) || oid <= 0) {
        missingRelationCount += 1
        continue
      }
      eligibleRoots.push({ spec, oid, isPartitioned: matched.relkind === 'p' })
      const list = rootOidToSpecs.get(oid) ?? []
      list.push(spec)
      rootOidToSpecs.set(oid, list)
    }

    const uniqueRootOids = Array.from(rootOidToSpecs.keys()).sort((a, b) => a - b)

    let leafRows: PhysicalLeafMetricRow[] = []
    let truncatedAtCap = false

    if (uniqueRootOids.length > 0) {
      const capPlusOne = physicalNodeCap + 1
      const rootOidsJson = JSON.stringify(uniqueRootOids.map((oid) => String(oid)))
      const fetched = await txEm.execute<PhysicalLeafMetricRow[]>(
        `WITH RECURSIVE tree(root_oid, node_oid, depth, path) AS (
           SELECT
             c.oid AS root_oid,
             c.oid AS node_oid,
             0 AS depth,
             ARRAY[c.oid] AS path
           FROM pg_catalog.pg_class c
           WHERE c.oid IN (SELECT value::oid FROM jsonb_array_elements_text(?::jsonb))
           UNION ALL
           SELECT
             t.root_oid,
             i.inhrelid AS node_oid,
             t.depth + 1 AS depth,
             t.path || i.inhrelid
           FROM tree t
           JOIN pg_catalog.pg_inherits i ON i.inhparent = t.node_oid
           JOIN pg_catalog.pg_class parent_c ON parent_c.oid = t.node_oid
           WHERE parent_c.relkind = 'p'
             AND t.depth < 16
             AND NOT (i.inhrelid = ANY(t.path))
         ),
         physical_leaves AS (
           SELECT DISTINCT
             t.root_oid,
             c.oid AS leaf_oid,
             (t.root_oid <> c.oid) AS is_partition_child
           FROM tree t
           JOIN pg_catalog.pg_class c ON c.oid = t.node_oid
           WHERE c.relkind = 'r'
             AND c.relpersistence <> 't'
         ),
         bounded_leaves AS (
           SELECT root_oid, leaf_oid, is_partition_child
           FROM physical_leaves
           ORDER BY leaf_oid ASC, root_oid ASC
           LIMIT ?
         )
         SELECT
           b.root_oid::bigint AS root_oid,
           b.leaf_oid::bigint AS leaf_oid,
           b.is_partition_child,
           pg_catalog.pg_table_size(c.oid)::text AS table_bytes,
           pg_catalog.pg_indexes_size(c.oid)::text AS index_bytes,
           pg_catalog.pg_total_relation_size(c.oid)::text AS total_bytes,
           s.n_live_tup::text AS n_live_tup,
           s.n_tup_ins::text AS n_tup_ins,
           s.last_analyze::text AS last_analyze,
           s.last_autoanalyze::text AS last_autoanalyze,
           c.reltuples::text AS reltuples
         FROM bounded_leaves b
         JOIN pg_catalog.pg_class c ON c.oid = b.leaf_oid
         LEFT JOIN pg_catalog.pg_stat_all_tables s ON s.relid = c.oid`,
        [rootOidsJson, capPlusOne],
      )

      if (fetched.length > physicalNodeCap) {
        truncatedAtCap = true
        leafRows = fetched.slice(0, physicalNodeCap)
      } else {
        leafRows = fetched
      }
    }

    // Deduplicate physical leaves so a partition leaf is folded into its owning
    // parent root once and never double-counted globally or on a separately mapped
    // child partition entity.
    const foldedPartitionLeafOids = new Set<number>()
    for (const row of leafRows) {
      if (row.is_partition_child) {
        foldedPartitionLeafOids.add(Number(row.leaf_oid))
      }
    }

    const leavesByRoot = new Map<number, PhysicalLeafMetricRow[]>()
    const globalLeafMetrics = new Map<number, PhysicalLeafMetricRow>()
    const seenRootLeafPairs = new Set<string>()
    for (const row of leafRows) {
      const rootOid = Number(row.root_oid)
      const leafOid = Number(row.leaf_oid)
      if (!row.is_partition_child && foldedPartitionLeafOids.has(leafOid)) {
        continue
      }
      const pairKey = `${rootOid}:${leafOid}`
      if (seenRootLeafPairs.has(pairKey)) continue
      seenRootLeafPairs.add(pairKey)
      const list = leavesByRoot.get(rootOid) ?? []
      list.push(row)
      leavesByRoot.set(rootOid, list)
      if (!globalLeafMetrics.has(leafOid)) {
        globalLeafMetrics.set(leafOid, row)
      }
    }

    // Build per-entity snapshots.
    const entities: DatabaseUsageEntitySnapshot[] = []
    let unknownEstimateCount = 0

    // Map spec -> matched root entry for quick lookup
    const eligibleBySpecId = new Map(eligibleRoots.map((item) => [item.spec.id, item]))

    for (const spec of inventory.relations) {
      const matched = eligibleBySpecId.get(spec.id)
      if (!matched) {
        const rootRow = rootByKey.get(`${spec.schemaName}\0${spec.tableName}`)
        const isMissing = !rootRow
        if (isMissing) {
          entities.push({
            id: spec.id,
            canonicalId: spec.canonicalId,
            entityName: spec.entityName,
            displayLabel: spec.displayLabel,
            moduleId: spec.moduleId,
            moduleLabel: spec.moduleLabel,
            ownerClaims: spec.ownerClaims,
            aliases: spec.aliases,
            schemaName: spec.schemaName,
            tableName: spec.tableName,
            qualifiedName: spec.qualifiedName,
            oid: null,
            isPartitioned: false,
            partitionCount: 0,
            tableBytes: null,
            indexBytes: null,
            totalBytes: null,
            estimatedRows: null,
            estimateQuality: 'unknown',
            missingRelation: true,
            source: spec.source,
          })
          unknownEstimateCount += 1
        }
        continue
      }

      const rootLeaves = leavesByRoot.get(matched.oid) ?? []
      if (rootLeaves.length === 0) {
        // Partitioned parent with zero physical leaf partitions (or truncated at cap).
        entities.push({
          id: spec.id,
          canonicalId: spec.canonicalId,
          entityName: spec.entityName,
          displayLabel: spec.displayLabel,
          moduleId: spec.moduleId,
          moduleLabel: spec.moduleLabel,
          ownerClaims: spec.ownerClaims,
          aliases: spec.aliases,
          schemaName: spec.schemaName,
          tableName: spec.tableName,
          qualifiedName: spec.qualifiedName,
          oid: matched.oid,
          isPartitioned: matched.isPartitioned,
          partitionCount: 0,
          tableBytes: truncatedAtCap ? null : '0',
          indexBytes: truncatedAtCap ? null : '0',
          totalBytes: truncatedAtCap ? null : '0',
          estimatedRows: truncatedAtCap ? null : '0',
          estimateQuality: truncatedAtCap ? 'unknown' : 'live_stats',
          missingRelation: false,
          source: spec.source,
        })
        if (truncatedAtCap) unknownEstimateCount += 1
        continue
      }

      let tableSum = 0n
      let indexSum = 0n
      let totalSum = 0n
      let rowSum = 0n
      let knownRowLeaves = 0
      let partitionChildCount = 0
      const leafQualities: DatabaseUsageEstimateQuality[] = []

      for (const leaf of rootLeaves) {
        if (leaf.is_partition_child) partitionChildCount += 1
        tableSum += parseNonNegativeBigInt(leaf.table_bytes) ?? 0n
        indexSum += parseNonNegativeBigInt(leaf.index_bytes) ?? 0n
        totalSum += parseNonNegativeBigInt(leaf.total_bytes) ?? 0n
        const est = resolveLeafRowEstimate(leaf)
        leafQualities.push(est.quality)
        if (est.rows !== null) {
          rowSum += est.rows
          knownRowLeaves += 1
        }
      }

      const estimateQuality = combineEstimateQualities(leafQualities)
      const estimatedRows = knownRowLeaves > 0 ? rowSum.toString() : null
      if (estimateQuality === 'unknown' || estimateQuality === 'partial') {
        unknownEstimateCount += 1
      }

      entities.push({
        id: spec.id,
        canonicalId: spec.canonicalId,
        entityName: spec.entityName,
        displayLabel: spec.displayLabel,
        moduleId: spec.moduleId,
        moduleLabel: spec.moduleLabel,
        ownerClaims: spec.ownerClaims,
        aliases: spec.aliases,
        schemaName: spec.schemaName,
        tableName: spec.tableName,
        qualifiedName: spec.qualifiedName,
        oid: matched.oid,
        isPartitioned: matched.isPartitioned,
        partitionCount: partitionChildCount,
        tableBytes: tableSum.toString(),
        indexBytes: indexSum.toString(),
        totalBytes: totalSum.toString(),
        estimatedRows,
        estimateQuality,
        missingRelation: false,
        source: spec.source,
      })
    }

    // Tracked global totals are computed over deduplicated physical leaf OIDs
    // so shared partitions or OIDs are never double-counted.
    let trackedBytesSum = 0n
    let trackedRowsSum = 0n
    let trackedKnownLeaves = 0
    const globalQualities: DatabaseUsageEstimateQuality[] = []

    for (const leaf of globalLeafMetrics.values()) {
      trackedBytesSum += parseNonNegativeBigInt(leaf.total_bytes) ?? 0n
      const est = resolveLeafRowEstimate(leaf)
      globalQualities.push(est.quality)
      if (est.rows !== null) {
        trackedRowsSum += est.rows
        trackedKnownLeaves += 1
      }
    }

    const trackedEstimateQuality =
      globalLeafMetrics.size === 0
        ? 'live_stats'
        : combineEstimateQualities(globalQualities)
    const trackedEstimatedRows =
      globalLeafMetrics.size === 0
        ? '0'
        : trackedKnownLeaves > 0
          ? trackedRowsSum.toString()
          : null

    // Roll up per-module summaries.
    const moduleMap = new Map<
      string,
      {
        id: string
        label: string
        entityCount: number
        totalBytes: bigint
        estimatedRows: bigint
        knownRowEntities: number
        qualities: DatabaseUsageEstimateQuality[]
      }
    >()

    for (const entity of entities) {
      let bucket = moduleMap.get(entity.moduleId)
      if (!bucket) {
        bucket = {
          id: entity.moduleId,
          label: entity.moduleLabel,
          entityCount: 0,
          totalBytes: 0n,
          estimatedRows: 0n,
          knownRowEntities: 0,
          qualities: [],
        }
        moduleMap.set(entity.moduleId, bucket)
      }
      bucket.entityCount += 1
      bucket.totalBytes += parseNonNegativeBigInt(entity.totalBytes) ?? 0n
      if (entity.estimatedRows !== null) {
        bucket.estimatedRows += parseNonNegativeBigInt(entity.estimatedRows) ?? 0n
        bucket.knownRowEntities += 1
      }
      bucket.qualities.push(entity.estimateQuality)
    }

    const modules = Array.from(moduleMap.values())
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        entityCount: entry.entityCount,
        totalBytes: entry.totalBytes.toString(),
        estimatedRows: entry.knownRowEntities > 0 ? entry.estimatedRows.toString() : null,
        estimateQuality: combineEstimateQualities(entry.qualities),
      }))
      .sort((left, right) => {
        const leftBytes = BigInt(left.totalBytes)
        const rightBytes = BigInt(right.totalBytes)
        if (leftBytes !== rightBytes) return rightBytes > leftBytes ? 1 : -1
        return left.label.localeCompare(right.label)
      })

    const totalUnsupported = inventory.unsupportedRelationCount + catalogUnsupportedCount
    const isPartial =
      truncatedAtCap
      || missingRelationCount > 0
      || inventory.ambiguousOwnershipCount > 0
      || totalUnsupported > 0
      || unknownEstimateCount > 0
      || inventory.rollingOwnershipFallback

    return {
      version: 1,
      deploymentId,
      inventoryFingerprint: inventory.fingerprint,
      collectedAt: now().toISOString(),
      databaseBytes: databaseBytes.toString(),
      trackedBytes: trackedBytesSum.toString(),
      trackedEstimatedRows,
      trackedEstimateQuality,
      coverage: {
        status: isPartial ? 'partial' : 'complete',
        enabledModuleCount: inventory.enabledModuleCount,
        attributedEntityCount: entities.length,
        physicalNodeCount: globalLeafMetrics.size,
        physicalNodeCap,
        truncatedAtCap,
        missingRelationCount,
        ambiguousOwnershipCount: inventory.ambiguousOwnershipCount,
        unsupportedRelationCount: totalUnsupported,
        unknownEstimateCount,
        rollingOwnershipFallback: inventory.rollingOwnershipFallback,
      },
      entities,
      modules,
    }
  }

  try {
    if (inExistingTransaction) {
      return await executeInTx(em)
    }
    const fork = em.fork({
      disableContextResolution: true,
      clear: true,
      useContext: false,
      disableTransactions: false,
    })
    return await fork.transactional(executeInTx)
  } catch (error) {
    const pgCode =
      typeof (error as { code?: unknown })?.code === 'string'
        ? (error as { code: string }).code
        : undefined
    logger.error('Database usage catalog collection failed', {
      pgCode: pgCode ?? 'unknown',
      relationCount: inventory.relations.length,
    })
    const sanitizedError = new Error(`Database usage catalog collection failed (${pgCode ?? 'unknown'})`)
    Object.defineProperty(sanitizedError, COLLECTOR_REPORTED_SYMBOL, {
      value: true,
      enumerable: false,
    })
    reportTelemetryError(sanitizedError, {
      module: 'database_usage',
      code: 'database_usage.collection_failed',
      attributes: { pgCode: pgCode ?? 'unknown' },
    })
    throw sanitizedError
  }
}
