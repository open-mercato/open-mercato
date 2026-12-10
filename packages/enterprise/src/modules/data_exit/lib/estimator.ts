import type { DataExitContext, DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ATTACHMENT_ENTITY_ID, type DataExitPlan, type PlannedItem } from './planner'
import { quoteIdentifier } from './scope'
import { buildCountQuery, buildTenantSharedCountQuery, type SqlExecutor } from './tableJsonExporter'

export type ItemEstimate = {
  moduleId: string
  strategyId: string
  format: string
  records: number
  files: number
  fileBytes: number
  bytes: number
  exact: boolean
  excludedTenantShared?: number
}

export type DataExitEstimateResult = {
  modules: ItemEstimate[]
  totals: { records: number; files: number; bytes: number }
  estimatedParts: number
}

export const JSON_COMPRESSION_RATIO = 0.3
const DEFAULT_ROW_BYTES = 512
const COUNT_TIMEOUT_MS = 5000
const STATEMENT_TIMEOUT_SQLSTATE = '57014'

const logger = createLogger('data_exit').child({ component: 'estimator' })

function reportEstimateError(error: unknown, code: string): void {
  if ((error as { code?: unknown } | null)?.code === STATEMENT_TIMEOUT_SQLSTATE) return
  logger.warn('Data exit estimate query failed', { err: error, code })
  getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: `data_exit.${code}` })
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

async function countWithTimeout(exec: SqlExecutor, sql: string, params: unknown[]): Promise<number | null> {
  try {
    const rows = await exec(sql, params, { statementTimeoutMs: COUNT_TIMEOUT_MS })
    return toNumber(rows[0]?.count)
  } catch (error) {
    reportEstimateError(error, 'estimate_count_failed')
    return null
  }
}

async function tableStats(exec: SqlExecutor, tableName: string): Promise<{ reltuples: number; rowBytes: number }> {
  try {
    const rows = await exec(
      `select greatest(c.reltuples, 0)::bigint as "reltuples", pg_total_relation_size(c.oid)::bigint as "bytes" from pg_class c where c.oid = to_regclass(?)`,
      [quoteIdentifier(tableName)],
    )
    const reltuples = toNumber(rows[0]?.reltuples)
    const bytes = toNumber(rows[0]?.bytes)
    return { reltuples, rowBytes: reltuples > 0 ? Math.max(64, Math.round(bytes / reltuples)) : DEFAULT_ROW_BYTES }
  } catch (error) {
    reportEstimateError(error, 'estimate_stats_failed')
    return { reltuples: 0, rowBytes: DEFAULT_ROW_BYTES }
  }
}

async function estimateFiles(exec: SqlExecutor, item: PlannedItem, scope: DataExitScope): Promise<{ files: number; bytes: number }> {
  if (item.kind !== 'table' || item.entityId !== ATTACHMENT_ENTITY_ID) return { files: 0, bytes: 0 }
  const count = buildCountQuery(item.plan, scope)
  const sql = count.sql.replace('count(*)::bigint as "count"', 'count(*)::bigint as "count", coalesce(sum("t"."file_size"), 0)::bigint as "bytes"')
  try {
    const rows = await exec(sql, count.params)
    return { files: toNumber(rows[0]?.count), bytes: toNumber(rows[0]?.bytes) }
  } catch (error) {
    reportEstimateError(error, 'estimate_files_failed')
    return { files: 0, bytes: 0 }
  }
}

export async function estimateItem(input: {
  exec: SqlExecutor
  item: PlannedItem
  scope: DataExitScope
  includeFiles: boolean
  strategyContext?: () => DataExitContext
}): Promise<ItemEstimate> {
  const { exec, item, scope, includeFiles } = input
  const base = { moduleId: item.moduleId, strategyId: item.strategyId, format: item.format }
  if (item.kind === 'strategy') {
    if (!input.strategyContext) return { ...base, records: 0, files: 0, fileBytes: 0, bytes: 0, exact: false }
    const result = await item.strategy.estimate(input.strategyContext())
    return {
      ...base,
      records: result.records,
      files: includeFiles ? result.files ?? 0 : 0,
      fileBytes: 0,
      bytes: result.bytes ?? result.records * DEFAULT_ROW_BYTES,
      exact: result.exact,
    }
  }
  const stats = await tableStats(exec, item.plan.table.tableName)
  const count = buildCountQuery(item.plan, scope)
  const exactCount = await countWithTimeout(exec, count.sql, count.params)
  const records = exactCount ?? 0
  const shared = buildTenantSharedCountQuery(item.plan, scope)
  const excludedTenantShared = shared ? await countWithTimeout(exec, shared.sql, shared.params) : null
  const files = includeFiles ? await estimateFiles(exec, item, scope) : { files: 0, bytes: 0 }
  return {
    ...base,
    records,
    files: files.files,
    fileBytes: files.bytes,
    bytes: Math.round(records * stats.rowBytes) + files.bytes,
    exact: exactCount !== null,
    ...(excludedTenantShared ? { excludedTenantShared } : {}),
  }
}

export function estimatePartCount(estimates: readonly ItemEstimate[], partSizeBytes: number, fileBytes: number): number {
  const jsonBytes = estimates.reduce((sum, entry) => sum + entry.bytes, 0) - fileBytes
  const total = Math.max(0, jsonBytes) * JSON_COMPRESSION_RATIO + fileBytes
  return Math.max(1, Math.ceil(total / partSizeBytes))
}

export async function estimatePlan(input: {
  exec: SqlExecutor
  plan: DataExitPlan
  scope: DataExitScope
  includeFiles: boolean
  partSizeBytes: number
  strategyContext?: () => DataExitContext
}): Promise<DataExitEstimateResult> {
  const modules: ItemEstimate[] = []
  for (const item of input.plan.items) {
    modules.push(
      await estimateItem({ exec: input.exec, item, scope: input.scope, includeFiles: input.includeFiles, strategyContext: input.strategyContext }),
    )
  }
  const fileBytes = modules.reduce((sum, entry) => sum + entry.fileBytes, 0)
  const totals = modules.reduce(
    (sum, entry) => ({ records: sum.records + entry.records, files: sum.files + entry.files, bytes: sum.bytes + entry.bytes }),
    { records: 0, files: 0, bytes: 0 },
  )
  return { modules, totals, estimatedParts: estimatePartCount(modules, input.partSizeBytes, fileBytes) }
}
