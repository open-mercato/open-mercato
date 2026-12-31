import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CacheStrategy } from '@open-mercato/cache'
import { runWithCacheTenant } from '@open-mercato/cache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getPrivacyDeclarations,
  type PrivacyTableTenantPurgeDeclaration,
} from '@open-mercato/shared/modules/privacy'
import { acquireTenantLifecycleLock, assertTenantPurgeInterlock } from './tenantLifecycleLock'
import { emitDirectoryEvent } from '../events'

const logger = createLogger('directory').child({ component: 'tenant-hard-purge' })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SQL_IDENT_RE = /^[a-z_][a-z0-9_]*$/
const TENANTS_TABLE = 'tenants'
const ORGANIZATIONS_TABLE = 'organizations'
const TENANT_COLUMN = 'tenant_id'
const ORGANIZATION_COLUMN = 'organization_id'
const LAST_TENANT_LOCK_KEY = 'directory_tenant_purge_last_tenant'
const MAX_CHILD_DEPTH = 4
const MAX_SELF_FK_PASSES = 64
const FK_VIOLATION = '23503'
const CHECK_VIOLATION = '23514'

type FkDeleteRule = 'a' | 'r' | 'c' | 'n' | 'd'

export type TenantPurgeForeignKey = {
  childTable: string
  childColumn: string
  parentTable: string
  parentColumn: string
  deleteRule: FkDeleteRule
  childNullable?: boolean
}

export type TenantPurgeSchema = {
  tenantTables: string[]
  nullableTenantTables?: string[]
  organizationTables?: string[]
  existingTables?: string[]
  tenantPurgeRules?: Record<string, PrivacyTableTenantPurgeDeclaration>
  foreignKeys: TenantPurgeForeignKey[]
}

export type TenantPurgeSelfForeignKey = {
  childColumn: string
  parentColumn: string
  childNullable: boolean
}

export type TenantPurgeTarget = {
  table: string
  strategy: 'tenant_root' | 'tenant_column' | 'org_column' | 'fk_child'
  predicate: string
  params: string[]
  selfNullColumns?: string[]
  selfFks?: TenantPurgeSelfForeignKey[]
}

export type TenantPurgeTableCount = {
  table: string
  strategy: TenantPurgeTarget['strategy']
  rows: number
}

export type TenantHardPurgeResult = {
  tenantId: string
  dryRun: boolean
  tables: TenantPurgeTableCount[]
  totalRows: number
  externalCleanup: { cacheCleared: boolean; searchPurgedEntities: number }
}

export class TenantHardPurgeError extends Error {
  constructor(
    readonly code:
      | 'invalid_tenant_id'
      | 'confirmation_mismatch'
      | 'tenant_not_found'
      | 'last_tenant'
      | 'foreign_key_blocked',
    message: string,
  ) {
    super(message)
    this.name = 'TenantHardPurgeError'
  }
}

export function isTenantPurgeApiEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return parseBooleanToken(env.OM_TENANT_PURGE_API_ENABLED) === true
}

function quoteIdent(ident: string): string {
  if (!SQL_IDENT_RE.test(ident)) throw new Error(`[internal] Unsafe SQL identifier: ${ident}`)
  return `"${ident}"`
}

type SqlRunner = Pick<EntityManager, 'execute'>

async function runSql<T>(runner: SqlRunner, sql: string, params: unknown[] = []): Promise<T[]> {
  const rows = await runner.execute(sql, params, 'all')
  return (Array.isArray(rows) ? rows : []) as T[]
}

export function collectRegisteredTenantPurgeRules(): Record<string, PrivacyTableTenantPurgeDeclaration> {
  const modules = tryGetModules()
  if (!modules || modules.length === 0) return {}
  const rules: Record<string, PrivacyTableTenantPurgeDeclaration> = {}
  for (const declaration of getPrivacyDeclarations(modules)) {
    if (!declaration.tenantPurge) continue
    for (const [table, rule] of Object.entries(declaration.tenantPurge)) {
      if (SQL_IDENT_RE.test(table)) rules[table] = rule
    }
  }
  return rules
}

export async function loadTenantPurgeSchema(runner: SqlRunner): Promise<TenantPurgeSchema> {
  const existingTableRows = await runSql<{ table_name: string }>(
    runner,
    `select cl.relname as table_name
       from pg_catalog.pg_class cl
       join pg_catalog.pg_namespace n on n.oid = cl.relnamespace
      where n.nspname = current_schema()
        and cl.relkind = 'r'
      order by cl.relname`,
  )
  const tenantRows = await runSql<{ table_name: string; is_nullable: boolean }>(
    runner,
    `select cl.relname as table_name, (not a.attnotnull) as is_nullable
       from pg_catalog.pg_attribute a
       join pg_catalog.pg_class cl on cl.oid = a.attrelid
       join pg_catalog.pg_namespace n on n.oid = cl.relnamespace
      where n.nspname = current_schema()
        and cl.relkind = 'r'
        and a.attnum > 0
        and not a.attisdropped
        and a.attname = ?
      order by cl.relname`,
    [TENANT_COLUMN],
  )
  const orgRows = await runSql<{ table_name: string }>(
    runner,
    `select cl.relname as table_name
       from pg_catalog.pg_attribute a
       join pg_catalog.pg_class cl on cl.oid = a.attrelid
       join pg_catalog.pg_namespace n on n.oid = cl.relnamespace
      where n.nspname = current_schema()
        and cl.relkind = 'r'
        and a.attnum > 0
        and not a.attisdropped
        and a.attname = ?
        and not exists (
          select 1
            from pg_catalog.pg_attribute ta
           where ta.attrelid = cl.oid
             and ta.attnum > 0
             and not ta.attisdropped
             and ta.attname = ?
        )
      order by cl.relname`,
    [ORGANIZATION_COLUMN, TENANT_COLUMN],
  )
  const fkRows = await runSql<{
    child_table: string
    child_column: string
    parent_table: string
    parent_column: string
    delete_rule: string
    child_nullable: boolean
  }>(
    runner,
    `select cl.relname as child_table, a.attname as child_column,
            pcl.relname as parent_table, pa.attname as parent_column,
            con.confdeltype::text as delete_rule,
            (not a.attnotnull) as child_nullable
       from pg_catalog.pg_constraint con
       join pg_catalog.pg_class cl on cl.oid = con.conrelid
       join pg_catalog.pg_namespace n on n.oid = cl.relnamespace
       join pg_catalog.pg_class pcl on pcl.oid = con.confrelid
       join pg_catalog.pg_namespace pn on pn.oid = pcl.relnamespace
       join pg_catalog.pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
       join pg_catalog.pg_attribute pa on pa.attrelid = con.confrelid and pa.attnum = con.confkey[1]
      where con.contype = 'f'
        and n.nspname = current_schema()
        and pn.nspname = current_schema()
        and cl.relkind = 'r'
        and pcl.relkind = 'r'
        and array_length(con.conkey, 1) = 1`,
  )
  const validTenantRows = tenantRows.filter((row) => SQL_IDENT_RE.test(row.table_name))
  return {
    tenantTables: validTenantRows.map((row) => row.table_name),
    nullableTenantTables: validTenantRows.filter((row) => row.is_nullable).map((row) => row.table_name),
    organizationTables: orgRows.map((row) => row.table_name).filter((name) => SQL_IDENT_RE.test(name)),
    existingTables: existingTableRows.map((row) => row.table_name).filter((name) => SQL_IDENT_RE.test(name)),
    tenantPurgeRules: collectRegisteredTenantPurgeRules(),
    foreignKeys: fkRows
      .filter((row) => [row.child_table, row.child_column, row.parent_table, row.parent_column].every((v) => SQL_IDENT_RE.test(v)))
      .map((row) => ({
        childTable: row.child_table,
        childColumn: row.child_column,
        parentTable: row.parent_table,
        parentColumn: row.parent_column,
        deleteRule: (['a', 'r', 'c', 'n', 'd'].includes(row.delete_rule) ? row.delete_rule : 'a') as FkDeleteRule,
        childNullable: Boolean(row.child_nullable),
      })),
  }
}

/**
 * Builds the tenant-scoped delete predicates. Every predicate is anchored on the
 * tenant id parameter: either `tenant_id = ?`, the tenant root row, an
 * `organization_id` subquery against `organizations`, or a foreign-key subquery
 * chain that ends in one of those. Nothing is ever selected without a tenant
 * anchor, so other tenants cannot be matched.
 */
export function buildTenantPurgeTargets(schema: TenantPurgeSchema, tenantId: string): TenantPurgeTarget[] {
  const targets = new Map<string, TenantPurgeTarget>()
  const nullableTenantSet = new Set(schema.nullableTenantTables ?? [])
  const existingTableSet = schema.existingTables ? new Set(schema.existingTables) : null
  const purgeRules = schema.tenantPurgeRules ?? {}
  const skippedTables = new Set<string>()
  const syntheticForeignKeys: TenantPurgeForeignKey[] = []

  for (const [table, rule] of Object.entries(purgeRules)) {
    if (rule.kind === 'global' || rule.kind === 'retained_evidence') {
      skippedTables.add(table)
      continue
    }
    if (existingTableSet && !existingTableSet.has(table)) continue
    quoteIdent(table)
    if (rule.kind === 'parent_links') {
      for (const link of rule.links) {
        quoteIdent(link.column)
        quoteIdent(link.parentTable)
        quoteIdent(link.parentColumn)
        syntheticForeignKeys.push({
          childTable: table,
          childColumn: link.column,
          parentTable: link.parentTable,
          parentColumn: link.parentColumn,
          deleteRule: 'a',
        })
      }
    } else if (rule.kind === 'nullable_tenant_fallback') {
      nullableTenantSet.add(table)
      for (const link of rule.links) {
        quoteIdent(link.column)
        quoteIdent(link.parentTable)
        quoteIdent(link.parentColumn)
        syntheticForeignKeys.push({
          childTable: table,
          childColumn: link.column,
          parentTable: link.parentTable,
          parentColumn: link.parentColumn,
          deleteRule: 'a',
        })
      }
    } else if (rule.kind === 'discriminator_scope') {
      quoteIdent(rule.discriminatorColumn)
      quoteIdent(rule.tenantColumn)
      for (const link of rule.extraParentLinks ?? []) {
        quoteIdent(link.column)
        quoteIdent(link.parentTable)
        quoteIdent(link.parentColumn)
        syntheticForeignKeys.push({
          childTable: table,
          childColumn: link.column,
          parentTable: link.parentTable,
          parentColumn: link.parentColumn,
          deleteRule: 'a',
        })
      }
    }
  }

  const allForeignKeys = [...schema.foreignKeys, ...syntheticForeignKeys]
  const selfNullByTable = new Map<string, Set<string>>()
  const selfFksByTable = new Map<string, Map<string, TenantPurgeSelfForeignKey>>()

  for (const fk of schema.foreignKeys) {
    if (fk.childTable === fk.parentTable && (fk.deleteRule === 'r' || fk.deleteRule === 'a')) {
      quoteIdent(fk.childTable)
      quoteIdent(fk.childColumn)
      quoteIdent(fk.parentColumn)
      const fks = selfFksByTable.get(fk.childTable) ?? new Map<string, TenantPurgeSelfForeignKey>()
      const key = `${fk.childColumn}->${fk.parentColumn}`
      fks.set(key, {
        childColumn: fk.childColumn,
        parentColumn: fk.parentColumn,
        childNullable: Boolean(fk.childNullable),
      })
      selfFksByTable.set(fk.childTable, fks)
      if (fk.childNullable) {
        const cols = selfNullByTable.get(fk.childTable) ?? new Set<string>()
        cols.add(fk.childColumn)
        selfNullByTable.set(fk.childTable, cols)
      }
    }
  }

  const withSelfNulls = (target: TenantPurgeTarget): TenantPurgeTarget => {
    const cols = selfNullByTable.get(target.table)
    const fks = selfFksByTable.get(target.table)
    return {
      ...target,
      ...(cols && cols.size > 0 ? { selfNullColumns: Array.from(cols).sort((a, b) => a.localeCompare(b, 'en')) } : {}),
      ...(fks && fks.size > 0
        ? {
            selfFks: Array.from(fks.entries())
              .sort(([a], [b]) => a.localeCompare(b, 'en'))
              .map(([, fk]) => fk),
          }
        : {}),
    }
  }

  targets.set(TENANTS_TABLE, withSelfNulls({
    table: TENANTS_TABLE,
    strategy: 'tenant_root',
    predicate: `${quoteIdent('id')} = ?`,
    params: [tenantId],
  }))
  for (const table of schema.tenantTables) {
    if (table === TENANTS_TABLE || skippedTables.has(table)) continue
    quoteIdent(table)
    targets.set(table, withSelfNulls({
      table,
      strategy: 'tenant_column',
      predicate: `${quoteIdent(TENANT_COLUMN)} = ?`,
      params: [tenantId],
    }))
  }
  if (targets.has(ORGANIZATIONS_TABLE)) {
    for (const table of schema.organizationTables ?? []) {
      if (table === TENANTS_TABLE || skippedTables.has(table) || targets.has(table)) continue
      quoteIdent(table)
      targets.set(table, withSelfNulls({
        table,
        strategy: 'org_column',
        predicate: `${quoteIdent(ORGANIZATION_COLUMN)} in (select ${quoteIdent('id')} from ${quoteIdent(ORGANIZATIONS_TABLE)} where ${quoteIdent(TENANT_COLUMN)} = ?)`,
        params: [tenantId],
      }))
    }
  }
  for (const [table, rule] of Object.entries(purgeRules)) {
    if (rule.kind !== 'discriminator_scope' || skippedTables.has(table) || targets.has(table)) continue
    if (existingTableSet && !existingTableSet.has(table)) continue
    targets.set(table, withSelfNulls({
      table,
      strategy: 'tenant_column',
      predicate: `(${quoteIdent(rule.discriminatorColumn)} = ? and ${quoteIdent(rule.tenantColumn)} = ?)`,
      params: [rule.discriminatorValue, tenantId],
    }))
  }

  const blockingKeys = allForeignKeys.filter(
    (fk) =>
      (fk.deleteRule === 'a' || fk.deleteRule === 'r')
      && fk.childTable !== fk.parentTable
      && !skippedTables.has(fk.childTable),
  )
  const baseTargets = new Map<string, { predicate: string; params: string[] }>()
  for (const [table, target] of targets) {
    baseTargets.set(table, { predicate: target.predicate, params: [...target.params] })
  }
  const edgeClauses = new Map<string, Map<string, { parentPredicate: string; clause: string; params: string[] }>>()

  for (let depth = 0; depth < MAX_CHILD_DEPTH; depth += 1) {
    const changedTables = new Set<string>()
    for (const fk of blockingKeys) {
      const parent = targets.get(fk.parentTable)
      if (!parent) continue

      const existing = targets.get(fk.childTable)
      const canAugmentNullableTenant = existing?.strategy === 'tenant_column' && nullableTenantSet.has(fk.childTable)
      const canAugmentFkChild = existing?.strategy === 'fk_child'
      if (existing && !canAugmentNullableTenant && !canAugmentFkChild) continue

      const edgeKey = `${fk.childTable}.${fk.childColumn}->${fk.parentTable}.${fk.parentColumn}`
      const tableEdges = edgeClauses.get(fk.childTable) ?? new Map()
      const previousEdge = tableEdges.get(edgeKey)
      if (previousEdge && previousEdge.parentPredicate === parent.predicate) continue

      const fkClause = `${quoteIdent(fk.childColumn)} in (select ${quoteIdent(fk.parentColumn)} from ${quoteIdent(fk.parentTable)} where ${parent.predicate})`
      const clause = canAugmentNullableTenant
        ? `(${quoteIdent(TENANT_COLUMN)} is null and ${fkClause})`
        : fkClause

      tableEdges.set(edgeKey, { parentPredicate: parent.predicate, clause, params: [...parent.params] })
      edgeClauses.set(fk.childTable, tableEdges)
      changedTables.add(fk.childTable)
    }
    if (changedTables.size === 0) break
    for (const table of changedTables) {
      const tableEdges = edgeClauses.get(table)!
      const base = baseTargets.get(table)
      const clauses: string[] = []
      const params: string[] = []
      if (base) {
        clauses.push(base.predicate)
        params.push(...base.params)
      }
      for (const edge of tableEdges.values()) {
        clauses.push(edge.clause)
        params.push(...edge.params)
      }
      const predicate = clauses.length === 1 ? clauses[0] : `(${clauses.join(' or ')})`
      const existing = targets.get(table)
      if (existing) {
        targets.set(table, { ...existing, predicate, params })
      } else {
        targets.set(table, withSelfNulls({ table, strategy: 'fk_child', predicate, params }))
      }
    }
  }
  return orderTargetsForDeletion(Array.from(targets.values()), allForeignKeys)
}

/** Children before parents (Kahn's algorithm); cycles keep a stable alphabetical tail. */
export function orderTargetsForDeletion(targets: TenantPurgeTarget[], foreignKeys: TenantPurgeForeignKey[]): TenantPurgeTarget[] {
  const byTable = new Map(targets.map((target) => [target.table, target]))
  const parentsOf = new Map<string, Set<string>>()
  const childCount = new Map<string, number>()
  for (const table of byTable.keys()) {
    parentsOf.set(table, new Set())
    childCount.set(table, 0)
  }
  const addEdge = (childTable: string, parentTable: string) => {
    if (childTable === parentTable) return
    if (!byTable.has(childTable) || !byTable.has(parentTable)) return
    const parents = parentsOf.get(childTable)!
    if (parents.has(parentTable)) return
    parents.add(parentTable)
    childCount.set(parentTable, (childCount.get(parentTable) ?? 0) + 1)
  }
  for (const fk of foreignKeys) addEdge(fk.childTable, fk.parentTable)
  for (const target of targets) {
    if (target.strategy === 'org_column') addEdge(target.table, ORGANIZATIONS_TABLE)
  }
  const ready = Array.from(byTable.keys()).filter((table) => childCount.get(table) === 0).sort((left, right) => left.localeCompare(right, 'en'))
  const ordered: TenantPurgeTarget[] = []
  const visited = new Set<string>()
  while (ready.length) {
    const table = ready.shift()!
    if (visited.has(table)) continue
    visited.add(table)
    ordered.push(byTable.get(table)!)
    for (const parent of Array.from(parentsOf.get(table) ?? []).sort((left, right) => left.localeCompare(right, 'en'))) {
      const remaining = (childCount.get(parent) ?? 0) - 1
      childCount.set(parent, remaining)
      if (remaining === 0) ready.push(parent)
    }
  }
  for (const table of Array.from(byTable.keys()).sort((left, right) => left.localeCompare(right, 'en'))) {
    if (!visited.has(table)) ordered.push(byTable.get(table)!)
  }
  const root = ordered.findIndex((target) => target.table === TENANTS_TABLE)
  if (root >= 0 && root !== ordered.length - 1) ordered.push(...ordered.splice(root, 1))
  return ordered
}

function hasSqlStateCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { code?: unknown; cause?: unknown }
  if (record.code === code) return true
  return record.cause ? hasSqlStateCode(record.cause, code) : false
}

function isForeignKeyViolation(error: unknown): boolean {
  return hasSqlStateCode(error, FK_VIOLATION)
}

async function countTarget(runner: SqlRunner, target: TenantPurgeTarget): Promise<number> {
  const rows = await runSql<{ count: string | number }>(
    runner,
    `select count(*)::bigint as count from ${quoteIdent(target.table)} where ${target.predicate}`,
    target.params,
  )
  return Number(rows[0]?.count ?? 0)
}

async function deleteTarget(runner: SqlRunner, target: TenantPurgeTarget): Promise<number> {
  const quotedTable = quoteIdent(target.table)
  let totalDeleted = 0

  if (target.selfFks && target.selfFks.length > 0) {
    const leafGuard = target.selfFks
      .map((fk) => `not exists (select 1 from ${quotedTable} as _om_self where _om_self.${quoteIdent(fk.childColumn)} = ${quotedTable}.${quoteIdent(fk.parentColumn)})`)
      .join(' and ')
    for (let pass = 0; pass < MAX_SELF_FK_PASSES; pass += 1) {
      const passRows = await runSql<{ count: string | number }>(
        runner,
        `with deleted as (delete from ${quotedTable} where (${target.predicate}) and ${leafGuard} returning 1) select count(*)::bigint as count from deleted`,
        target.params,
      )
      const passCount = Number(passRows[0]?.count ?? 0)
      totalDeleted += passCount
      if (passCount === 0) break
    }
    if (totalDeleted > 0 && (await countTarget(runner, target)) === 0) {
      return totalDeleted
    }
  }

  for (const col of target.selfNullColumns ?? []) {
    const quotedCol = quoteIdent(col)
    await runner.execute('savepoint om_tenant_purge_self_null', [], 'run')
    try {
      await runner.execute(
        `update ${quotedTable} set ${quotedCol} = null where (${target.predicate}) and ${quotedCol} is not null`,
        target.params,
        'run',
      )
      await runner.execute('release savepoint om_tenant_purge_self_null', [], 'run')
    } catch (error) {
      await runner.execute('rollback to savepoint om_tenant_purge_self_null', [], 'run')
      await runner.execute('release savepoint om_tenant_purge_self_null', [], 'run')
      if (!hasSqlStateCode(error, CHECK_VIOLATION)) throw error
    }
  }
  const rows = await runSql<{ count: string | number }>(
    runner,
    `with deleted as (delete from ${quotedTable} where ${target.predicate} returning 1) select count(*)::bigint as count from deleted`,
    target.params,
  )
  return totalDeleted + Number(rows[0]?.count ?? 0)
}

async function deleteWithRetries(runner: SqlRunner, targets: TenantPurgeTarget[]): Promise<TenantPurgeTableCount[]> {
  const deleted = new Map<string, number>()
  let pending = [...targets]
  while (pending.length) {
    const blocked: TenantPurgeTarget[] = []
    for (const target of pending) {
      await runner.execute('savepoint om_tenant_purge', [], 'run')
      try {
        const count = await deleteTarget(runner, target)
        deleted.set(target.table, (deleted.get(target.table) ?? 0) + count)
        await runner.execute('release savepoint om_tenant_purge', [], 'run')
      } catch (error) {
        await runner.execute('rollback to savepoint om_tenant_purge', [], 'run')
        await runner.execute('release savepoint om_tenant_purge', [], 'run')
        if (!isForeignKeyViolation(error)) throw error
        blocked.push(target)
      }
    }
    if (blocked.length === pending.length) {
      throw new TenantHardPurgeError(
        'foreign_key_blocked',
        `[internal] Tenant purge blocked by foreign keys on: ${blocked.map((target) => target.table).join(', ')}`,
      )
    }
    pending = blocked
  }
  return targets.map((target) => ({ table: target.table, strategy: target.strategy, rows: deleted.get(target.table) ?? 0 }))
}

type FulltextStrategyLike = { clearIndex?: (tenantId: string) => Promise<void> }
type SearchServiceLike = {
  purge: (entityId: string, tenantId: string) => Promise<void>
  getStrategy?: (strategyId: string) => FulltextStrategyLike | undefined
}
type SearchIndexerLike = { getAllEntityConfigs?: () => Array<{ entityId: string }> }
type RbacCacheLike = { invalidateTenantCache?: (tenantId: string) => Promise<void> }

async function cleanupExternalStores(container: AwilixContainer, tenantId: string): Promise<TenantHardPurgeResult['externalCleanup']> {
  let cacheCleared = false
  let searchPurgedEntities = 0
  try {
    const rbac = tryResolve<RbacCacheLike>(container, 'rbacService')
    await rbac?.invalidateTenantCache?.(tenantId)
  } catch (error) {
    logger.warn('Tenant purge RBAC cache invalidation failed', { err: error, tenantId })
    reportTelemetryError(error, { module: 'directory', code: 'directory.tenant_purge_rbac_cache_cleanup_failed' })
  }
  try {
    const cache = tryResolve<CacheStrategy>(container, 'cache')
    if (cache) {
      await runWithCacheTenant(tenantId, () => cache.clear())
      cacheCleared = true
    }
  } catch (error) {
    logger.warn('Tenant purge cache cleanup failed', { err: error, tenantId })
    reportTelemetryError(error, { module: 'directory', code: 'directory.tenant_purge_cache_cleanup_failed' })
  }
  let search: SearchServiceLike | undefined
  let entityIds: string[] = []
  try {
    search = tryResolve<SearchServiceLike>(container, 'searchService')
    const indexer = tryResolve<SearchIndexerLike>(container, 'searchIndexer')
    entityIds = Array.from(new Set((indexer?.getAllEntityConfigs?.() ?? []).map((cfg) => cfg.entityId).filter(Boolean)))
  } catch (error) {
    logger.warn('Tenant purge search service resolution failed', { err: error, tenantId })
    reportTelemetryError(error, { module: 'directory', code: 'directory.tenant_purge_search_resolve_failed' })
  }
  if (search && typeof search.purge === 'function') {
    for (const entityId of entityIds) {
      try {
        await search.purge(entityId, tenantId)
        searchPurgedEntities += 1
      } catch (error) {
        logger.warn('Tenant purge search entity cleanup failed', { err: error, tenantId, entityId })
        reportTelemetryError(error, { module: 'directory', code: 'directory.tenant_purge_search_cleanup_failed' })
      }
    }
  }
  try {
    const fulltext = search?.getStrategy?.('fulltext')
    if (fulltext && typeof fulltext.clearIndex === 'function') {
      await fulltext.clearIndex(tenantId)
    }
  } catch (error) {
    logger.warn('Tenant purge fulltext index cleanup failed', { err: error, tenantId })
    reportTelemetryError(error, { module: 'directory', code: 'directory.tenant_purge_fulltext_cleanup_failed' })
  }
  return { cacheCleared, searchPurgedEntities }
}

export type TenantHardPurgeOptions = {
  tenantId: string
  dryRun: boolean
  confirm?: string | null
  actorId?: string | null
}

/**
 * Permanently deletes a tenant and every row that belongs to it. Unlike the
 * `directory.tenants.delete` command (soft delete) this cannot be undone.
 * Runs in one transaction under the per-tenant lifecycle advisory lock; a
 * foreign key that cannot be satisfied (for example a row of another tenant
 * referencing purged data) aborts the whole purge.
 */
export async function runTenantHardPurge(
  em: EntityManager,
  container: AwilixContainer,
  options: TenantHardPurgeOptions,
): Promise<TenantHardPurgeResult> {
  const tenantId = options.tenantId.trim().toLowerCase()
  if (!UUID_RE.test(tenantId)) throw new TenantHardPurgeError('invalid_tenant_id', '[internal] Tenant id must be a UUID')
  if (!options.dryRun && (options.confirm ?? '').trim().toLowerCase() !== tenantId) {
    throw new TenantHardPurgeError('confirmation_mismatch', '[internal] Confirmation must repeat the tenant id')
  }
  const isolated = em.fork({ clear: true, freshEventManager: true, useContext: false })
  const tables = await isolated.transactional(async (tx) => {
    if (!options.dryRun) {
      await acquireTenantLifecycleLock(tx, tenantId)
      await assertTenantPurgeInterlock(container, tx, tenantId, 'delete')
      await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [LAST_TENANT_LOCK_KEY], 'run')
    }
    const tenantRows = await runSql<{ id: string }>(
      tx,
      options.dryRun
        ? `select id from ${quoteIdent(TENANTS_TABLE)} where id = ?`
        : `select id from ${quoteIdent(TENANTS_TABLE)} where id = ? for update`,
      [tenantId],
    )
    if (!tenantRows.length) throw new TenantHardPurgeError('tenant_not_found', '[internal] Tenant not found')
    const otherTenants = await runSql<{ count: string | number }>(
      tx,
      `select count(*)::bigint as count from ${quoteIdent(TENANTS_TABLE)} where id <> ? and deleted_at is null and is_active = true`,
      [tenantId],
    )
    if (Number(otherTenants[0]?.count ?? 0) === 0) {
      throw new TenantHardPurgeError('last_tenant', '[internal] Refusing to purge the only tenant of the installation')
    }
    const targets = buildTenantPurgeTargets(await loadTenantPurgeSchema(tx), tenantId)
    if (options.dryRun) {
      const counts: TenantPurgeTableCount[] = []
      for (const target of targets) counts.push({ table: target.table, strategy: target.strategy, rows: await countTarget(tx, target) })
      return counts
    }
    return deleteWithRetries(tx, targets)
  })
  const nonEmpty = tables.filter((entry) => entry.rows > 0)
  const totalRows = nonEmpty.reduce((sum, entry) => sum + entry.rows, 0)
  const externalCleanup = options.dryRun
    ? { cacheCleared: false, searchPurgedEntities: 0 }
    : await cleanupExternalStores(container, tenantId)
  if (!options.dryRun) {
    try {
      await emitDirectoryEvent('directory.tenant.purged', {
        id: tenantId,
        totalRows,
        actorId: options.actorId ?? null,
      }, { tenantId: null, organizationId: null })
    } catch (error) {
      logger.warn('Failed to emit directory.tenant.purged event', { err: error, tenantId })
      reportTelemetryError(error, { module: 'directory', code: 'directory.tenant_purge_event_emit_failed' })
    }
  }
  logger.info(options.dryRun ? 'Tenant purge dry run' : 'Tenant purged', {
    tenantId,
    actorId: options.actorId ?? null,
    tables: nonEmpty.length,
    totalRows,
  })
  return { tenantId, dryRun: options.dryRun, tables: nonEmpty, totalRows, externalCleanup }
}
