import path from 'node:path'
import { sql, type RawBuilder } from 'kysely'
import type { z } from 'zod'
import { buildScopeConditions, inspectTableSchemas } from './insert'
import { computeSha256Hex, readJsonFile } from './state'
import type {
  LinkedReferencePool,
  LinkedReferenceSummary,
  PerfSeedDb,
  ScopeMode,
  SeedScope,
  TableSchemaInfo,
} from './types'

export type LoadScopedReferenceIdsInput = {
  table: string
  key?: string
  scope: SeedScope
  scopeMode?: ScopeMode
  schema?: TableSchemaInfo | null
  hasDeletedAt?: boolean
  includeDeleted?: boolean
  idColumn?: string
  where?: RawBuilder<unknown>
  limit?: number
  minCount?: number
}

export type LoadScopedReferenceRowsInput = LoadScopedReferenceIdsInput & {
  columns: readonly string[]
  fingerprintRows?: boolean
}

export type LoadUpstreamCatalogOptions<TCatalog = Record<string, unknown>> = {
  cwd?: string
  schema?: z.ZodType<TCatalog>
  expectedScope?: SeedScope
  expectedSuite?: string
}

export type LoadedUpstreamCatalog<TCatalog = Record<string, unknown>> = {
  catalog: TCatalog
  catalogPath: string
  fingerprint: string
}

export type ExtractCatalogReferencePoolInput<TCatalog, TItem = string> = {
  key: string
  catalogPath: string
  catalog: TCatalog
  extractIds: (catalog: TCatalog) => readonly string[]
  extractRows?: (catalog: TCatalog) => readonly TItem[]
  dedupe?: boolean
  minCount?: number
  extraFingerprintInputs?: unknown
}

export function computeReferenceFingerprint(ids: readonly string[], extra?: unknown): string {
  const payload: Record<string, unknown> = {
    count: ids.length,
    ids,
  }
  if (extra !== undefined) {
    payload.extra = extra
  }
  return computeSha256Hex(payload)
}

async function resolveHasDeletedAt(
  db: PerfSeedDb,
  table: string,
  options: { schema?: TableSchemaInfo | null; hasDeletedAt?: boolean; includeDeleted?: boolean },
): Promise<boolean> {
  if (options.includeDeleted) return false
  if (options.hasDeletedAt !== undefined) return options.hasDeletedAt
  if (options.schema) return options.schema.softDeleteTables.has(table)
  const inspected = await inspectTableSchemas(db, [table])
  return inspected.softDeleteTables.has(table)
}

function buildLimitClause(limit: number | undefined): RawBuilder<unknown> {
  if (limit === undefined) return sql``
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`[internal] perfSeed: limit must be a positive integer (received ${String(limit)})`)
  }
  return sql` limit ${limit}`
}

export async function loadScopedReferenceIds(
  db: PerfSeedDb,
  input: LoadScopedReferenceIdsInput,
): Promise<LinkedReferencePool<{ id: string }>> {
  const idColumn = input.idColumn ?? 'id'
  const hasDeletedAt = await resolveHasDeletedAt(db, input.table, input)
  const conditions = buildScopeConditions(input.table, input.scope, {
    scopeMode: input.scopeMode,
    hasDeletedAt,
    includeDeleted: input.includeDeleted,
    where: input.where,
  })
  const whereClause = sql.join(conditions, sql` and `)
  const limitClause = buildLimitClause(input.limit)

  const result = await sql<Record<string, unknown>>`
    select ${sql.ref(idColumn)} as id
    from ${sql.table(input.table)}
    where ${whereClause}
    order by ${sql.ref(idColumn)} asc${limitClause}
  `.execute(db)

  const ids = result.rows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  if (input.minCount !== undefined && ids.length < input.minCount) {
    throw new Error(
      `[internal] perfSeed: expected at least ${input.minCount} existing rows in ${input.table} for linking, found ${ids.length}`,
    )
  }

  const rows = ids.map((id) => ({ id }))
  return {
    key: input.key ?? input.table,
    source: 'database',
    table: input.table,
    ids,
    rows,
    count: ids.length,
    fingerprint: computeReferenceFingerprint(ids),
  }
}

export async function loadScopedReferenceRows<TRow extends Record<string, unknown> = Record<string, unknown>>(
  db: PerfSeedDb,
  input: LoadScopedReferenceRowsInput,
): Promise<LinkedReferencePool<TRow>> {
  const idColumn = input.idColumn ?? 'id'
  const selectedColumns = Array.from(new Set([idColumn, ...input.columns]))
  if (!selectedColumns.length) {
    throw new Error('[internal] perfSeed: loadScopedReferenceRows requires at least one column')
  }
  const hasDeletedAt = await resolveHasDeletedAt(db, input.table, input)
  const conditions = buildScopeConditions(input.table, input.scope, {
    scopeMode: input.scopeMode,
    hasDeletedAt,
    includeDeleted: input.includeDeleted,
    where: input.where,
  })
  const whereClause = sql.join(conditions, sql` and `)
  const limitClause = buildLimitClause(input.limit)

  const result = await sql<TRow>`
    select ${sql.join(selectedColumns.map((column) => sql.ref(column)))}
    from ${sql.table(input.table)}
    where ${whereClause}
    order by ${sql.ref(idColumn)} asc${limitClause}
  `.execute(db)

  const rows = result.rows
  const ids = rows
    .map((row) => row[idColumn])
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  if (input.minCount !== undefined && rows.length < input.minCount) {
    throw new Error(
      `[internal] perfSeed: expected at least ${input.minCount} existing rows in ${input.table} for linking, found ${rows.length}`,
    )
  }

  return {
    key: input.key ?? input.table,
    source: 'database',
    table: input.table,
    ids,
    rows,
    count: rows.length,
    fingerprint: computeReferenceFingerprint(ids, input.fingerprintRows ? rows : undefined),
  }
}

export async function loadUpstreamCatalog<TCatalog = Record<string, unknown>>(
  filePath: string,
  options: LoadUpstreamCatalogOptions<TCatalog> = {},
): Promise<LoadedUpstreamCatalog<TCatalog>> {
  const resolvedPath = options.cwd ? path.resolve(options.cwd, filePath) : path.resolve(filePath)
  const catalog = await readJsonFile<TCatalog>(resolvedPath, options.schema)
  const record = catalog as Record<string, unknown>

  if (options.expectedSuite !== undefined) {
    const suite = typeof record?.suite === 'string' ? record.suite : null
    if (suite !== options.expectedSuite) {
      throw new Error(
        `[internal] perfSeed: upstream catalog ${resolvedPath} suite mismatch (expected=${options.expectedSuite}, actual=${String(suite)})`,
      )
    }
  }

  if (options.expectedScope) {
    const tenantId = typeof record?.tenantId === 'string' ? record.tenantId.toLowerCase() : null
    const organizationId = typeof record?.organizationId === 'string' ? record.organizationId.toLowerCase() : null
    if (
      tenantId !== options.expectedScope.tenantId.toLowerCase()
      || organizationId !== options.expectedScope.organizationId.toLowerCase()
    ) {
      throw new Error(
        `[internal] perfSeed: upstream catalog ${resolvedPath} scope mismatch (expected=${options.expectedScope.tenantId}/${options.expectedScope.organizationId}, actual=${String(tenantId)}/${String(organizationId)})`,
      )
    }
  }

  return {
    catalog,
    catalogPath: resolvedPath,
    fingerprint: computeSha256Hex(catalog),
  }
}

export function extractCatalogReferencePool<TCatalog, TItem = string>(
  input: ExtractCatalogReferencePoolInput<TCatalog, TItem>,
): LinkedReferencePool<TItem> {
  const rawIds = input.extractIds(input.catalog).filter((id) => typeof id === 'string' && id.length > 0)
  const ids = input.dedupe === false ? [...rawIds] : Array.from(new Set(rawIds))
  const rows = input.extractRows
    ? [...input.extractRows(input.catalog)]
    : (ids as unknown as TItem[])

  if (input.minCount !== undefined && ids.length < input.minCount) {
    throw new Error(
      `[internal] perfSeed: expected at least ${input.minCount} linked references for "${input.key}" in ${input.catalogPath}, found ${ids.length}`,
    )
  }

  return {
    key: input.key,
    source: 'catalog',
    catalogPath: input.catalogPath,
    ids,
    rows,
    count: ids.length,
    fingerprint: computeReferenceFingerprint(ids, input.extraFingerprintInputs),
  }
}

export function summarizeLinkedPools(
  pools: readonly LinkedReferencePool<unknown>[],
): Record<string, LinkedReferenceSummary> {
  const summaries: Record<string, LinkedReferenceSummary> = {}
  const sorted = [...pools].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
  for (const pool of sorted) {
    summaries[pool.key] = {
      source: pool.source,
      ...(pool.table !== undefined ? { table: pool.table } : {}),
      ...(pool.catalogPath !== undefined ? { catalogPath: pool.catalogPath } : {}),
      count: pool.count,
      fingerprint: pool.fingerprint,
    }
  }
  return summaries
}

export function linkedPoolsFingerprint(pools: readonly LinkedReferencePool<unknown>[]): string {
  return computeSha256Hex(summarizeLinkedPools(pools))
}
