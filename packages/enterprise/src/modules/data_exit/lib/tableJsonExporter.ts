import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataExitGdprReturnEntityPolicy, DataExitMode, DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { isRotationCiphertextShape } from '@open-mercato/shared/lib/encryption/aes'
import { parseDecryptedGdprNestedPaths, projectGdprReturnRow, sanitizeDynamicGdprNestedPaths } from './gdprReturn'
import { buildScopeFilter, buildTenantSharedFilter, quoteIdentifier, type ResolvedScopeRule, type TableDescriptor } from './scope'

export type SqlExecutorOptions = { statementTimeoutMs?: number }

export type SqlExecutor = (sql: string, params: unknown[], options?: SqlExecutorOptions) => Promise<Record<string, unknown>[]>

export type RowDecryptor = (
  entityId: string,
  row: Record<string, unknown>,
  scope: { tenantId: string; organizationId: string | null },
) => Promise<Record<string, unknown>>

export type TableExportPlan = {
  table: TableDescriptor
  rule: ResolvedScopeRule
  exportedColumns: string[]
  omittedColumns: string[]
  includeTenantSharedRows: boolean
  internalReadColumns?: string[]
  gdprReturnPolicy?: DataExitGdprReturnEntityPolicy | null
}

export type TableBatch = {
  rows: Record<string, unknown>[]
  cursor: unknown[] | null
  done: boolean
  omittedFields?: string[]
  omittedNestedPaths?: string[]
  unresolvedSources?: Array<{ target: string; reason: 'missing_projection' | 'unclassified_custom_entity_doc' }>
}

export class DataExitError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? `[internal] ${code}`)
    this.name = 'DataExitError'
  }
}

const ROW_ALIAS = 't'

function keyColumns(plan: TableExportPlan): string[] {
  if (plan.table.primaryKey.length > 0) return plan.table.primaryKey
  throw new DataExitError('primary_key_missing', `[internal] Table ${plan.table.tableName} has no primary key`)
}

export function buildBatchQuery(
  plan: TableExportPlan,
  scope: DataExitScope,
  after: unknown[] | null,
  limit: number,
): { sql: string; params: unknown[] } {
  const filter = buildScopeFilter(ROW_ALIAS, plan.rule, scope, { includeTenantSharedRows: plan.includeTenantSharedRows })
  const keys = keyColumns(plan)
  const selected = Array.from(new Set([...keys, ...plan.exportedColumns, ...(plan.internalReadColumns ?? [])]))
  const columnList = selected.map((column) => `${quoteIdentifier(ROW_ALIAS)}.${quoteIdentifier(column)}`).join(', ')
  const conditions = [...filter.conditions]
  const params = [...filter.params]
  if (after && after.length === keys.length) {
    const left = keys.map((column) => `${quoteIdentifier(ROW_ALIAS)}.${quoteIdentifier(column)}`).join(', ')
    const right = keys.map(() => '?').join(', ')
    conditions.push(keys.length === 1 ? `${left} > ${right}` : `(${left}) > (${right})`)
    params.push(...after)
  }
  const orderBy = keys.map((column) => `${quoteIdentifier(ROW_ALIAS)}.${quoteIdentifier(column)} asc`).join(', ')
  const sql = [
    `select ${columnList} from ${quoteIdentifier(plan.table.tableName)} ${quoteIdentifier(ROW_ALIAS)}`,
    ...filter.joins,
    conditions.length ? `where ${conditions.join(' and ')}` : '',
    `order by ${orderBy}`,
    'limit ?',
  ]
    .filter(Boolean)
    .join(' ')
  params.push(limit)
  return { sql, params }
}

export function buildCountQuery(
  plan: TableExportPlan,
  scope: DataExitScope,
): { sql: string; params: unknown[] } {
  const filter = buildScopeFilter(ROW_ALIAS, plan.rule, scope, { includeTenantSharedRows: plan.includeTenantSharedRows })
  const sql = [
    `select count(*)::bigint as "count" from ${quoteIdentifier(plan.table.tableName)} ${quoteIdentifier(ROW_ALIAS)}`,
    ...filter.joins,
    filter.conditions.length ? `where ${filter.conditions.join(' and ')}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return { sql, params: filter.params }
}

export function buildTenantSharedCountQuery(
  plan: TableExportPlan,
  scope: DataExitScope,
): { sql: string; params: unknown[] } | null {
  if (plan.includeTenantSharedRows) return null
  const filter = buildTenantSharedFilter(ROW_ALIAS, plan.rule, scope)
  if (!filter) return null
  const sql = [
    `select count(*)::bigint as "count" from ${quoteIdentifier(plan.table.tableName)} ${quoteIdentifier(ROW_ALIAS)}`,
    ...filter.joins,
    `where ${filter.conditions.join(' and ')}`,
  ].join(' ')
  return { sql, params: filter.params }
}

export function toJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'bigint') return value.toString()
  if (Buffer.isBuffer(value)) return value.toString('base64')
  if (Array.isArray(value)) return value.map(toJsonValue)
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) result[key] = toJsonValue(entry)
    return result
  }
  return value
}

function serializeRow(row: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const column of columns) result[column] = toJsonValue(row[column])
  return result
}

function assertNoCiphertext(value: unknown): void {
  if (isRotationCiphertextShape(value)) throw new DataExitError('encryption_key_unavailable')
  if (Array.isArray(value)) {
    for (const entry of value) assertNoCiphertext(entry)
  } else if (value !== null && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    for (const entry of Object.values(value)) assertNoCiphertext(entry)
  }
}

export function resolveRowScope(
  row: Record<string, unknown>,
  scope: DataExitScope,
): { tenantId: string; organizationId: string | null } {
  const organizationId = typeof row.organization_id === 'string' ? row.organization_id : scope.organizationId
  return { tenantId: scope.tenantId, organizationId }
}

export async function readTableBatch(input: {
  exec: SqlExecutor
  plan: TableExportPlan
  scope: DataExitScope
  mode: DataExitMode
  after: unknown[] | null
  limit: number
  decrypt?: RowDecryptor
  em?: EntityManager | null
}): Promise<TableBatch> {
  const { exec, plan, scope, mode, after, limit, decrypt, em } = input
  const query = buildBatchQuery(plan, scope, after, limit)
  const rawRows = await exec(query.sql, query.params)
  const keys = keyColumns(plan)
  const rows: Record<string, unknown>[] = []
  const omittedFieldsSet = new Set<string>()
  const omittedNestedPathsSet = new Set<string>()
  const unresolvedMap = new Map<string, { target: string; reason: 'missing_projection' | 'unclassified_custom_entity_doc' }>()
  const policy = plan.gdprReturnPolicy ?? null
  for (const raw of rawRows) {
    let row = raw
    if (mode === 'plain') {
      if (!decrypt) throw new DataExitError('decryptor_missing')
      if (plan.table.entityId) {
        row = await decrypt(plan.table.entityId, raw, resolveRowScope(raw, scope))
      }
      if (!policy) {
        assertNoCiphertext(row)
      }
    }
    if (policy) {
      let effectivePolicy: DataExitGdprReturnEntityPolicy = policy
      if (policy.resolveDynamicNestedPaths) {
        const dynamic = await policy.resolveDynamicNestedPaths({
          em: em ?? null,
          scope,
          row,
        })
        if (dynamic?.unresolved) {
          unresolvedMap.set(`${dynamic.unresolved.target}\0${dynamic.unresolved.reason}`, dynamic.unresolved)
        } else if (dynamic?.allowNestedPaths) {
          const safeDynamicPaths = sanitizeDynamicGdprNestedPaths(
            dynamic.allowNestedPaths,
            policy.dynamicNestedColumns,
          )
          if (Object.keys(safeDynamicPaths).length > 0) {
            effectivePolicy = {
              ...policy,
              allowNestedPaths: {
                ...(policy.allowNestedPaths ?? {}),
                ...safeDynamicPaths,
              },
            }
          }
        }
      }
      const prepared = mode === 'plain' ? parseDecryptedGdprNestedPaths(raw, row, effectivePolicy, assertNoCiphertext) : row
      const projection = projectGdprReturnRow(prepared, effectivePolicy)
      if (mode === 'plain') {
        assertNoCiphertext(projection.projected)
      }
      for (const field of projection.omittedFields) omittedFieldsSet.add(field)
      for (const nestedPath of projection.omittedNestedPaths) omittedNestedPathsSet.add(nestedPath)
      rows.push(toJsonValue(projection.projected) as Record<string, unknown>)
    } else {
      rows.push(serializeRow(row, plan.exportedColumns))
    }
  }
  const last = rawRows[rawRows.length - 1]
  const cursor = last ? keys.map((column) => toJsonValue(last[column])) : after
  const unresolvedSources = Array.from(unresolvedMap.values())
  return {
    rows,
    cursor,
    done: rawRows.length < limit,
    ...(policy
      ? {
          omittedFields: Array.from(omittedFieldsSet).sort((left, right) => left.localeCompare(right)),
          omittedNestedPaths: Array.from(omittedNestedPathsSet).sort((left, right) => left.localeCompare(right)),
          ...(unresolvedSources.length > 0 ? { unresolvedSources } : {}),
        }
      : {}),
  }
}
