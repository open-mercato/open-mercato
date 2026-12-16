import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { getPrivacyDeclarations, type ModulePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import type { Module } from '@open-mercato/shared/modules/registry'

const SQL_IDENT_RE = /^[a-z][a-z0-9_]*$/

export type TenantPurgeRuleKind =
  | 'retained_evidence'
  | 'tenant_root'
  | 'global'
  | 'tenant_column'
  | 'organization_column'
  | 'fk_parent'
  | 'explicit_parent'
  | 'explicit_scope_column'
  | 'outside_inventory'
  | 'unmapped'

export type TenantPurgeParentLink = {
  column: string
  parentTable: string
  parentColumn: string
}

export type SnapshotForeignKeyDef = {
  columnNames: string[]
  referencedTableName: string
  referencedColumnNames: string[]
  deleteRule?: string
}

export type SnapshotTableDef = {
  name: string
  moduleId: string
  columns: string[]
  nullableColumns: Set<string>
  foreignKeys: SnapshotForeignKeyDef[]
}

export type TenantPurgeTableRule = {
  table: string
  moduleId: string
  kind: TenantPurgeRuleKind
  reason?: string
  parentLinks?: TenantPurgeParentLink[]
  nullTenantParentLinks?: TenantPurgeParentLink[]
  selfRefNullColumns?: string[]
  cycleBreakNullColumns?: string[]
  customScopeKind?: 'enterprise_kms_scopes' | 'enterprise_kms_dek_envelopes'
  outsideScopeColumn?: 'tenant_id' | 'organization_id'
}

export type ExternalStoreInventoryEntry = {
  storeKey: string
  kind: 'attachments' | 'data_exit_parts' | 'search' | 'query_index' | 'owner_prune_expired' | 'unmapped'
  moduleId: string
  classId?: string
  handler?: string
  derivedStores?: string[]
  reason?: string
}

export type TenantPurgeStaticInventory = {
  tables: Map<string, TenantPurgeTableRule>
  deletionOrder: TenantPurgeTableRule[]
  retainedEvidenceTables: string[]
  globalTables: string[]
  unmappedTables: Array<{ table: string; moduleId: string; reason: string }>
  snapshotRoots: string[]
}

export type LiveDatabaseInventoryInspection = {
  liveTableSet: Set<string>
  liveTableColumns: Map<string, Set<string>>
  outsideInventoryTables: TenantPurgeTableRule[]
  unmappedLiveTables: Array<{ table: string; reason: string }>
}

/**
 * Tables retained as instance-level governance audit evidence across tenant purge.
 * They have no destructive foreign key to `tenants` and never store subject lookup inputs.
 */
export const RETAINED_EVIDENCE_TABLES: Readonly<Record<string, string>> = {
  privacy_governance_operations:
    'Instance governance operation ledger retaining purge status, worker leases, redacted counters, and unresolved-store codes.',
  privacy_governance_plans:
    'Short-lived governance preview token and policy/inventory digest ledger linked from privacy_governance_operations.',
}

/**
 * Snapshot tables explicitly classified as global (containing zero tenant-scoped data).
 */
export const GLOBAL_PURGE_TABLES: Readonly<Record<string, string>> = {
  app_initializations: 'Instance bootstrap initialization marker.',
  feature_toggles: 'Global feature toggle definitions (per-tenant overrides live in feature_toggles_overrides).',
  example_items: 'Global example catalog fixture table with no tenant data.',
  search_token_entity_types: 'Global search token entity-type lookup dictionary.',
  search_token_fields: 'Global search token field-name lookup dictionary.',
  backup_runs: 'Instance-scoped whole-database backup execution ledger.',
  enterprise_kms_bindings: 'Singleton instance KMS driver binding metadata.',
  enterprise_kms_maintenance_checkpoints: 'Instance-level KMS key maintenance checkpoints.',
  agent_pricing_discrepancies: 'Instance-wide model price discrepancy ledger with no tenant ownership.',
  onboarding_existing_account_notices: 'Instance-wide onboarding notice throttle keyed by email hash.',
  scheduler_trigger_heartbeats: 'Instance scheduler worker heartbeat table.',
}

/**
 * PostgreSQL/framework infrastructure tables that may exist in `public` outside module snapshots.
 */
export const INFRASTRUCTURE_NON_TENANT_TABLES: ReadonlySet<string> = new Set([
  'mikro_orm_migrations',
  'vector_search_migrations',
  'spatial_ref_sys',
  'geography_columns',
  'geometry_columns',
])

export function isInfrastructureNonTenantTable(tableName: string): boolean {
  const configuredVectorMigrations = process.env.SEARCH_PGVECTOR_MIGRATIONS_TABLE?.trim()
  return (
    INFRASTRUCTURE_NON_TENANT_TABLES.has(tableName)
    || tableName.startsWith('mikro_orm_migrations_')
    || (Boolean(configuredVectorMigrations) && tableName === configuredVectorMigrations)
  )
}

/**
 * Explicit parent-column mapping for snapshot tables that carry neither `tenant_id`,
 * `organization_id`, nor a snapshot foreign key to a tenant-scoped parent.
 */
export const EXPLICIT_PARENT_TABLE_MAP: Readonly<Record<string, TenantPurgeParentLink[]>> = {
  message_access_tokens: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
  message_objects: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
  message_recipients: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
  data_exit_part_files: [{ column: 'run_id', parentTable: 'data_exit_runs', parentColumn: 'id' }],
  data_exit_parts: [{ column: 'run_id', parentTable: 'data_exit_runs', parentColumn: 'id' }],
  data_exit_run_items: [{ column: 'run_id', parentTable: 'data_exit_runs', parentColumn: 'id' }],
}

/**
 * Tables with nullable `tenant_id` where rows belonging to a tenant's users or SSO configs
 * may store `tenant_id IS NULL` (see enterprise privacy coverage spec).
 */
const NULLABLE_TENANT_PARENT_FALLBACKS: Readonly<Record<string, TenantPurgeParentLink[]>> = {
  sso_identities: [
    { column: 'user_id', parentTable: 'users', parentColumn: 'id' },
    { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
  ],
  sso_role_grants: [
    { column: 'user_id', parentTable: 'users', parentColumn: 'id' },
    { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
  ],
  sso_user_deactivations: [
    { column: 'user_id', parentTable: 'users', parentColumn: 'id' },
    { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
  ],
  scim_provisioning_log: [
    { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
  ],
}

/**
 * Built-in derived stores already accounted for by dedicated tenant purge stages
 * (search purge + clearIndex and DB query_index/search_tokens table purges).
 */
const BUILTIN_DERIVED_STORE_MODULES: Readonly<Record<string, 'search' | 'query_index'>> = {
  search: 'search',
  query_index: 'query_index',
}

export function quoteSqlIdent(ident: string): string {
  if (!SQL_IDENT_RE.test(ident)) {
    throw new Error(`[privacy:tenant_purge] Unsafe SQL identifier: "${ident}"`)
  }
  return `"${ident}"`
}

function normalizeReferencedTable(raw: string | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^public\./, '')
}

type RawSnapshotTable = {
  name?: string
  columns?: Record<string, { name?: string; nullable?: boolean }>
  foreignKeys?: Record<
    string,
    {
      columnNames?: string[]
      referencedTableName?: string
      referencedColumnNames?: string[]
      deleteRule?: string
    }
  >
}

type RawSnapshotFile = {
  tables?: RawSnapshotTable[]
}

function collectCandidateRootsFromBase(baseDir: string, into: Set<string>): void {
  const packagesDir = path.join(baseDir, 'packages')
  if (fs.existsSync(packagesDir)) {
    for (const pkg of fs.readdirSync(packagesDir).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
      const candidate = path.join(packagesDir, pkg, 'src', 'modules')
      if (fs.existsSync(candidate)) into.add(candidate)
    }
    const templateModules = path.join(packagesDir, 'create-app', 'template', 'src', 'modules')
    if (fs.existsSync(templateModules)) into.add(templateModules)
  }

  const appsDir = path.join(baseDir, 'apps')
  if (fs.existsSync(appsDir)) {
    for (const app of fs.readdirSync(appsDir).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
      const candidate = path.join(appsDir, app, 'src', 'modules')
      if (fs.existsSync(candidate)) into.add(candidate)
    }
  }

  const localModules = path.join(baseDir, 'src', 'modules')
  if (fs.existsSync(localModules)) into.add(localModules)

  const officialDir = path.join(baseDir, 'external', 'official-modules')
  if (fs.existsSync(officialDir)) {
    for (const pkg of fs.readdirSync(officialDir).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
      const candidate = path.join(officialDir, pkg, 'src', 'modules')
      if (fs.existsSync(candidate)) into.add(candidate)
    }
  }

  const nodeModulesScope = path.join(baseDir, 'node_modules', '@open-mercato')
  if (fs.existsSync(nodeModulesScope)) {
    for (const pkg of fs.readdirSync(nodeModulesScope).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
      const srcCandidate = path.join(nodeModulesScope, pkg, 'src', 'modules')
      const distCandidate = path.join(nodeModulesScope, pkg, 'dist', 'modules')
      if (fs.existsSync(srcCandidate)) into.add(srcCandidate)
      else if (fs.existsSync(distCandidate)) into.add(distCandidate)
    }
  }
}

function resolveDefaultSnapshotStartDirs(): string[] {
  const dirs: string[] = [process.cwd()]
  if (typeof __dirname === 'string' && __dirname.length > 0) {
    dirs.push(__dirname)
  }
  const initCwd = typeof process.env.INIT_CWD === 'string' ? process.env.INIT_CWD.trim() : ''
  if (initCwd) {
    dirs.push(initCwd)
  }
  const argv1 = typeof process.argv?.[1] === 'string' ? process.argv[1].trim() : ''
  if (argv1) {
    dirs.push(path.dirname(path.resolve(argv1)))
  }
  return dirs
}

export function discoverModuleSnapshotRoots(startDirs: readonly string[] = resolveDefaultSnapshotStartDirs()): string[] {
  const roots = new Set<string>()
  for (const rawStart of startDirs) {
    let dir = path.resolve(rawStart)
    for (let depth = 0; depth < 8; depth += 1) {
      if (fs.existsSync(path.join(dir, 'packages')) && fs.existsSync(path.join(dir, 'package.json'))) {
        collectCandidateRootsFromBase(dir, roots)
        break
      }
      if (fs.existsSync(path.join(dir, 'src', 'modules')) && fs.existsSync(path.join(dir, 'package.json'))) {
        collectCandidateRootsFromBase(dir, roots)
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return Array.from(roots).sort((a, b) => a.localeCompare(b, 'en'))
}

export function loadSnapshotTables(moduleRoots: readonly string[]): Map<string, SnapshotTableDef> {
  const byName = new Map<string, SnapshotTableDef>()
  for (const root of moduleRoots) {
    if (!fs.existsSync(root)) continue
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const moduleId = entry.name
      const snapshotPath = path.join(root, moduleId, 'migrations', '.snapshot-open-mercato.json')
      if (!fs.existsSync(snapshotPath)) continue
      let parsed: RawSnapshotFile
      try {
        parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as RawSnapshotFile
      } catch {
        continue
      }
      for (const rawTable of parsed.tables ?? []) {
        const name = typeof rawTable?.name === 'string' ? rawTable.name.trim() : ''
        if (!name || !SQL_IDENT_RE.test(name)) continue
        const rawCols = rawTable.columns ?? {}
        const columns = Object.keys(rawCols).filter((col) => SQL_IDENT_RE.test(col))
        const nullableColumns = new Set<string>()
        for (const col of columns) {
          if (rawCols[col]?.nullable === true) nullableColumns.add(col)
        }
        const foreignKeys: SnapshotForeignKeyDef[] = []
        for (const fk of Object.values(rawTable.foreignKeys ?? {})) {
          const refTable = normalizeReferencedTable(fk?.referencedTableName)
          const colNames = Array.isArray(fk?.columnNames) ? fk.columnNames.filter((c) => SQL_IDENT_RE.test(c)) : []
          const refCols = Array.isArray(fk?.referencedColumnNames)
            ? fk.referencedColumnNames.filter((c) => SQL_IDENT_RE.test(c))
            : []
          if (refTable && SQL_IDENT_RE.test(refTable) && colNames.length > 0 && colNames.length === refCols.length) {
            foreignKeys.push({
              columnNames: colNames,
              referencedTableName: refTable,
              referencedColumnNames: refCols,
              deleteRule: typeof fk?.deleteRule === 'string' ? fk.deleteRule.toLowerCase() : undefined,
            })
          }
        }
        const existing = byName.get(name)
        if (!existing) {
          byName.set(name, { name, moduleId, columns, nullableColumns, foreignKeys })
        } else {
          // Merge columns/FKs if the same table appears in both monorepo packages and app/template snapshots.
          const mergedCols = new Set([...existing.columns, ...columns])
          for (const col of nullableColumns) existing.nullableColumns.add(col)
          existing.columns = Array.from(mergedCols).sort((a, b) => a.localeCompare(b, 'en'))
          if (existing.foreignKeys.length === 0 && foreignKeys.length > 0) {
            existing.foreignKeys = foreignKeys
          }
        }
      }
    }
  }
  return byName
}

function isTenantScopedRuleKind(kind: TenantPurgeRuleKind): boolean {
  return (
    kind === 'tenant_column'
    || kind === 'organization_column'
    || kind === 'fk_parent'
    || kind === 'explicit_parent'
    || kind === 'explicit_scope_column'
    || kind === 'outside_inventory'
  )
}

export function buildTenantPurgeStaticInventory(options: {
  snapshotRoots?: readonly string[]
  extraSnapshotTables?: ReadonlyArray<SnapshotTableDef>
} = {}): TenantPurgeStaticInventory {
  const snapshotRoots = options.snapshotRoots
    ? [...options.snapshotRoots]
    : discoverModuleSnapshotRoots()
  const snapshotMap = loadSnapshotTables(snapshotRoots)
  for (const extra of options.extraSnapshotTables ?? []) {
    snapshotMap.set(extra.name, extra)
  }

  const rules = new Map<string, TenantPurgeTableRule>()
  const retainedEvidenceTables: string[] = []
  const globalTables: string[] = []
  const unresolvedNames: string[] = []

  // Pass 1: Direct rules (retained_evidence, tenant_root, global, explicit_scope_column, tenant_column, organization_column)
  for (const def of Array.from(snapshotMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const colSet = new Set(def.columns)
    const selfRefNullColumns = def.foreignKeys
      .filter((fk) => fk.referencedTableName === def.name && fk.columnNames.length === 1)
      .map((fk) => fk.columnNames[0])
      .filter((col) => def.nullableColumns.has(col))

    if (def.name in RETAINED_EVIDENCE_TABLES) {
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'retained_evidence',
        reason: RETAINED_EVIDENCE_TABLES[def.name],
      })
      retainedEvidenceTables.push(def.name)
      continue
    }

    if (def.name === 'tenants') {
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'tenant_root',
      })
      continue
    }

    if (def.name in GLOBAL_PURGE_TABLES) {
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'global',
        reason: GLOBAL_PURGE_TABLES[def.name],
      })
      globalTables.push(def.name)
      continue
    }

    if (def.name === 'enterprise_kms_scopes' && colSet.has('scope_kind') && colSet.has('logical_key_id')) {
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'explicit_scope_column',
        customScopeKind: 'enterprise_kms_scopes',
        ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
      })
      continue
    }

    if (
      def.name === 'enterprise_kms_dek_envelopes'
      && colSet.has('scope_kind')
      && colSet.has('logical_key_id')
      && colSet.has('scope_id')
    ) {
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'explicit_scope_column',
        customScopeKind: 'enterprise_kms_dek_envelopes',
        parentLinks: [{ column: 'scope_id', parentTable: 'enterprise_kms_scopes', parentColumn: 'id' }],
        ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
      })
      continue
    }

    if (colSet.has('tenant_id')) {
      const nullFallbacks = (NULLABLE_TENANT_PARENT_FALLBACKS[def.name] ?? []).filter((link) =>
        colSet.has(link.column),
      )
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'tenant_column',
        ...(nullFallbacks.length > 0 ? { nullTenantParentLinks: nullFallbacks } : {}),
        ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
      })
      continue
    }

    if (colSet.has('organization_id')) {
      rules.set(def.name, {
        table: def.name,
        moduleId: def.moduleId,
        kind: 'organization_column',
        ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
      })
      continue
    }

    unresolvedNames.push(def.name)
  }

  // Pass 2: Iterative resolution via snapshot foreign keys and explicit parent map (handles multi-hop chains)
  const pending = new Set(unresolvedNames)
  let progressed = true
  while (progressed && pending.size > 0) {
    progressed = false
    for (const name of Array.from(pending).sort((a, b) => a.localeCompare(b, 'en'))) {
      const def = snapshotMap.get(name)!
      const colSet = new Set(def.columns)
      const selfRefNullColumns = def.foreignKeys
        .filter((fk) => fk.referencedTableName === def.name && fk.columnNames.length === 1)
        .map((fk) => fk.columnNames[0])
        .filter((col) => def.nullableColumns.has(col))

      const fkLinks: TenantPurgeParentLink[] = []
      for (const fk of def.foreignKeys) {
        if (fk.referencedTableName === def.name) continue
        if (fk.columnNames.length !== 1 || fk.referencedColumnNames.length !== 1) continue
        const parentRule = rules.get(fk.referencedTableName)
        if (parentRule && isTenantScopedRuleKind(parentRule.kind)) {
          fkLinks.push({
            column: fk.columnNames[0],
            parentTable: fk.referencedTableName,
            parentColumn: fk.referencedColumnNames[0],
          })
        }
      }
      if (fkLinks.length > 0) {
        rules.set(name, {
          table: name,
          moduleId: def.moduleId,
          kind: 'fk_parent',
          parentLinks: fkLinks,
          ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
        })
        pending.delete(name)
        progressed = true
        continue
      }

      const explicitLinks = EXPLICIT_PARENT_TABLE_MAP[name]
      if (explicitLinks && explicitLinks.length > 0) {
        const validLinks = explicitLinks.filter((link) => {
          if (!colSet.has(link.column)) return false
          const parentRule = rules.get(link.parentTable)
          return Boolean(parentRule && isTenantScopedRuleKind(parentRule.kind))
        })
        if (validLinks.length > 0) {
          rules.set(name, {
            table: name,
            moduleId: def.moduleId,
            kind: 'explicit_parent',
            parentLinks: validLinks,
            ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
          })
          pending.delete(name)
          progressed = true
        }
      }
    }
  }

  const unmappedTables: Array<{ table: string; moduleId: string; reason: string }> = []
  for (const name of Array.from(pending).sort((a, b) => a.localeCompare(b, 'en'))) {
    const def = snapshotMap.get(name)!
    const reason =
      'Snapshot table has no tenant_id, no organization_id, no tenant-scoped snapshot foreign key, no explicit parent map, and is not classified as global or retained evidence.'
    rules.set(name, {
      table: name,
      moduleId: def.moduleId,
      kind: 'unmapped',
      reason,
    })
    unmappedTables.push({ table: name, moduleId: def.moduleId, reason })
  }

  // Pass 3: Deterministic topological deletion order (children before parents, organizations before tenants, tenants last)
  const purgeableRules = Array.from(rules.values()).filter(
    (rule) => isTenantScopedRuleKind(rule.kind) || rule.kind === 'tenant_root',
  )
  const purgeableNames = new Set(purgeableRules.map((r) => r.table))
  // Directed edge child -> parent means child must be deleted BEFORE parent.
  const childToParents = new Map<string, Set<string>>()
  const cycleBreakNullColumns = new Map<string, Set<string>>()

  for (const rule of purgeableRules) {
    childToParents.set(rule.table, new Set())
  }

  for (const rule of purgeableRules) {
    if (rule.kind === 'tenant_root') continue
    const def = snapshotMap.get(rule.table)
    const parents = childToParents.get(rule.table)!

    if (purgeableNames.has('tenants') && rule.table !== 'tenants') {
      parents.add('tenants')
    }
    if (rule.kind === 'organization_column' && purgeableNames.has('organizations') && rule.table !== 'organizations') {
      parents.add('organizations')
    }
    for (const link of rule.parentLinks ?? []) {
      if (link.parentTable !== rule.table && purgeableNames.has(link.parentTable)) {
        parents.add(link.parentTable)
      }
    }
    for (const link of rule.nullTenantParentLinks ?? []) {
      if (link.parentTable !== rule.table && purgeableNames.has(link.parentTable)) {
        parents.add(link.parentTable)
      }
    }
    for (const fk of def?.foreignKeys ?? []) {
      const ref = fk.referencedTableName
      if (!ref || ref === rule.table || !purgeableNames.has(ref)) continue
      // Check if ref -> rule.table already forms a 2-cycle (e.g. promotions.rule_group_id [SET NULL] <-> promotion_rule_groups.promotion_id [CASCADE])
      if (fk.deleteRule === 'set null' && fk.columnNames.length === 1 && def?.nullableColumns.has(fk.columnNames[0])) {
        const refDef = snapshotMap.get(ref)
        const hasReverseEdge = (refDef?.foreignKeys ?? []).some((rev) => rev.referencedTableName === rule.table)
        if (hasReverseEdge) {
          let cols = cycleBreakNullColumns.get(rule.table)
          if (!cols) {
            cols = new Set()
            cycleBreakNullColumns.set(rule.table, cols)
          }
          cols.add(fk.columnNames[0])
          continue
        }
      }
      parents.add(ref)
    }
  }

  for (const [table, cols] of cycleBreakNullColumns.entries()) {
    const rule = rules.get(table)
    if (rule) {
      rule.cycleBreakNullColumns = Array.from(cols).sort((a, b) => a.localeCompare(b, 'en'))
    }
  }

  // Kahn's topological sort where child -> parent means parent has indegree from its children.
  const indegree = new Map<string, number>()
  for (const name of purgeableNames) indegree.set(name, 0)
  for (const [, parents] of childToParents.entries()) {
    for (const parent of parents) {
      indegree.set(parent, (indegree.get(parent) ?? 0) + 1)
    }
  }

  const ready: string[] = Array.from(indegree.entries())
    .filter(([, deg]) => deg === 0)
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b, 'en'))

  const orderedNames: string[] = []
  while (ready.length > 0) {
    const current = ready.shift()!
    orderedNames.push(current)
    for (const parent of childToParents.get(current) ?? []) {
      const nextDeg = (indegree.get(parent) ?? 1) - 1
      indegree.set(parent, nextDeg)
      if (nextDeg === 0) {
        ready.push(parent)
        ready.sort((a, b) => a.localeCompare(b, 'en'))
      }
    }
  }

  // Append any residual cyclic tables deterministically (keeping `tenants` strictly last).
  const remaining = Array.from(purgeableNames)
    .filter((name) => !orderedNames.includes(name))
    .sort((a, b) => {
      if (a === 'tenants') return 1
      if (b === 'tenants') return -1
      return a.localeCompare(b, 'en')
    })
  for (const name of remaining) {
    orderedNames.push(name)
  }

  // Guarantee `tenants` is strictly last if present.
  const tenantsIdx = orderedNames.indexOf('tenants')
  if (tenantsIdx >= 0 && tenantsIdx !== orderedNames.length - 1) {
    orderedNames.splice(tenantsIdx, 1)
    orderedNames.push('tenants')
  }

  const deletionOrder = orderedNames.map((name) => rules.get(name)!)

  return {
    tables: rules,
    deletionOrder,
    retainedEvidenceTables: retainedEvidenceTables.sort((a, b) => a.localeCompare(b, 'en')),
    globalTables: globalTables.sort((a, b) => a.localeCompare(b, 'en')),
    unmappedTables,
    snapshotRoots,
  }
}

export async function inspectLiveDatabaseInventory(
  em: EntityManager,
  staticInventory: TenantPurgeStaticInventory,
): Promise<LiveDatabaseInventoryInspection> {
  const rows = (await em
    .fork()
    .getConnection()
    .execute(
      `select c.table_name as "tableName", c.column_name as "columnName"
       from information_schema.columns c
       join information_schema.tables t
         on t.table_schema = c.table_schema and t.table_name = c.table_name
       where c.table_schema = 'public'
         and t.table_type = 'BASE TABLE'
       order by c.table_name asc, c.ordinal_position asc`,
    )) as Array<{ tableName?: string; columnName?: string }>

  const liveTableSet = new Set<string>()
  const liveTableColumns = new Map<string, Set<string>>()

  for (const row of rows) {
    const tableName = typeof row.tableName === 'string' ? row.tableName.trim() : ''
    const columnName = typeof row.columnName === 'string' ? row.columnName.trim() : ''
    if (!tableName || !SQL_IDENT_RE.test(tableName)) continue
    liveTableSet.add(tableName)
    let cols = liveTableColumns.get(tableName)
    if (!cols) {
      cols = new Set<string>()
      liveTableColumns.set(tableName, cols)
    }
    if (columnName && SQL_IDENT_RE.test(columnName)) {
      cols.add(columnName)
    }
  }

  const outsideInventoryTables: TenantPurgeTableRule[] = []
  const unmappedLiveTables: Array<{ table: string; reason: string }> = []

  for (const tableName of Array.from(liveTableSet).sort((a, b) => a.localeCompare(b, 'en'))) {
    if (staticInventory.tables.has(tableName)) continue
    if (isInfrastructureNonTenantTable(tableName)) continue
    const cols = liveTableColumns.get(tableName) ?? new Set<string>()
    if (cols.has('tenant_id')) {
      outsideInventoryTables.push({
        table: tableName,
        moduleId: 'outside_inventory',
        kind: 'outside_inventory',
        outsideScopeColumn: 'tenant_id',
      })
    } else if (cols.has('organization_id')) {
      outsideInventoryTables.push({
        table: tableName,
        moduleId: 'outside_inventory',
        kind: 'outside_inventory',
        outsideScopeColumn: 'organization_id',
      })
    } else {
      unmappedLiveTables.push({
        table: tableName,
        reason: 'Live database table is outside module snapshots and has neither tenant_id nor organization_id.',
      })
    }
  }

  return {
    liveTableSet,
    liveTableColumns,
    outsideInventoryTables,
    unmappedLiveTables,
  }
}

export type ScopedSqlPredicate = {
  sql: string
  params: unknown[]
  empty?: boolean
}

export function buildTenantScopedPredicate(
  rule: TenantPurgeTableRule,
  allRules: ReadonlyMap<string, TenantPurgeTableRule>,
  context: {
    tenantId: string
    organizationIds: readonly string[]
    liveTableSet?: ReadonlySet<string>
  },
  depth: number = 0,
): ScopedSqlPredicate {
  if (depth > 8) {
    throw new Error(`[privacy:tenant_purge] Parent rule recursion limit exceeded for table "${rule.table}"`)
  }

  switch (rule.kind) {
    case 'tenant_root':
      return {
        sql: `${quoteSqlIdent('id')} = ?`,
        params: [context.tenantId],
      }

    case 'outside_inventory':
      if (rule.outsideScopeColumn === 'organization_id') {
        if (context.organizationIds.length === 0) {
          return { sql: '1 = 0', params: [], empty: true }
        }
        const placeholders = context.organizationIds.map(() => '?').join(', ')
        return {
          sql: `${quoteSqlIdent('organization_id')} in (${placeholders})`,
          params: [...context.organizationIds],
        }
      }
      return {
        sql: `${quoteSqlIdent('tenant_id')} = ?`,
        params: [context.tenantId],
      }

    case 'tenant_column': {
      const clauses: string[] = [`${quoteSqlIdent('tenant_id')} = ?`]
      const params: unknown[] = [context.tenantId]
      for (const link of rule.nullTenantParentLinks ?? []) {
        if (context.liveTableSet && !context.liveTableSet.has(link.parentTable)) continue
        const parentRule = allRules.get(link.parentTable)
        if (!parentRule) continue
        const parentPred = buildTenantScopedPredicate(parentRule, allRules, context, depth + 1)
        if (parentPred.empty) continue
        clauses.push(
          `(${quoteSqlIdent('tenant_id')} is null and ${quoteSqlIdent(link.column)} in (select ${quoteSqlIdent(link.parentColumn)} from ${quoteSqlIdent(link.parentTable)} where ${parentPred.sql}))`,
        )
        params.push(...parentPred.params)
      }
      return {
        sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' or ')})`,
        params,
      }
    }

    case 'organization_column': {
      if (context.organizationIds.length === 0) {
        return { sql: '1 = 0', params: [], empty: true }
      }
      const placeholders = context.organizationIds.map(() => '?').join(', ')
      return {
        sql: `${quoteSqlIdent('organization_id')} in (${placeholders})`,
        params: [...context.organizationIds],
      }
    }

    case 'explicit_scope_column': {
      if (rule.customScopeKind === 'enterprise_kms_scopes') {
        return {
          sql: `(${quoteSqlIdent('scope_kind')} = ? and ${quoteSqlIdent('logical_key_id')} = ?)`,
          params: ['tenant', context.tenantId],
        }
      }
      if (rule.customScopeKind === 'enterprise_kms_dek_envelopes') {
        const hasScopes = !context.liveTableSet || context.liveTableSet.has('enterprise_kms_scopes')
        if (!hasScopes) {
          return {
            sql: `(${quoteSqlIdent('scope_kind')} = ? and ${quoteSqlIdent('logical_key_id')} = ?)`,
            params: ['tenant', context.tenantId],
          }
        }
        return {
          sql: `((${quoteSqlIdent('scope_kind')} = ? and ${quoteSqlIdent('logical_key_id')} = ?) or ${quoteSqlIdent('scope_id')} in (select ${quoteSqlIdent('id')} from ${quoteSqlIdent('enterprise_kms_scopes')} where ${quoteSqlIdent('scope_kind')} = ? and ${quoteSqlIdent('logical_key_id')} = ?))`,
          params: ['tenant', context.tenantId, 'tenant', context.tenantId],
        }
      }
      throw new Error(`[privacy:tenant_purge] Unsupported customScopeKind for "${rule.table}"`)
    }

    case 'fk_parent':
    case 'explicit_parent': {
      const clauses: string[] = []
      const params: unknown[] = []
      for (const link of rule.parentLinks ?? []) {
        if (context.liveTableSet && !context.liveTableSet.has(link.parentTable)) continue
        const parentRule = allRules.get(link.parentTable)
        if (!parentRule) continue
        const parentPred = buildTenantScopedPredicate(parentRule, allRules, context, depth + 1)
        if (parentPred.empty) continue
        clauses.push(
          `${quoteSqlIdent(link.column)} in (select ${quoteSqlIdent(link.parentColumn)} from ${quoteSqlIdent(link.parentTable)} where ${parentPred.sql})`,
        )
        params.push(...parentPred.params)
      }
      if (clauses.length === 0) {
        return { sql: '1 = 0', params: [], empty: true }
      }
      return {
        sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' or ')})`,
        params,
      }
    }

    case 'global':
    case 'retained_evidence':
    case 'unmapped':
      return { sql: '1 = 0', params: [], empty: true }
  }
}

export type ExternalStoreDiscoverySource = {
  id: string
  privacy?: Module['privacy']
}

export function discoverExternalStoreInventory(
  modules?: ReadonlyArray<ExternalStoreDiscoverySource>,
): ExternalStoreInventoryEntry[] {
  const entries: ExternalStoreInventoryEntry[] = [
    {
      storeKey: 'attachments:objects',
      kind: 'attachments',
      moduleId: 'attachments',
    },
    {
      storeKey: 'data_exit:parts',
      kind: 'data_exit_parts',
      moduleId: 'data_exit',
    },
  ]

  let declarations: ModulePrivacyDeclaration[] = []
  try {
    const activeModules = modules ?? getModules()
    declarations = getPrivacyDeclarations(activeModules)
  } catch {
    declarations = []
  }

  for (const decl of declarations) {
    for (const dataClass of decl.dataClasses) {
      const derivedStores = Array.isArray(dataClass.derivedStores)
        ? dataClass.derivedStores.filter((item) => typeof item === 'string' && item.trim().length > 0)
        : []
      if (derivedStores.length === 0) continue

      const builtinKind = BUILTIN_DERIVED_STORE_MODULES[decl.moduleId]
      if (builtinKind) {
        entries.push({
          storeKey: `${decl.moduleId}:${dataClass.id}`,
          kind: builtinKind,
          moduleId: decl.moduleId,
          classId: dataClass.id,
          handler: dataClass.handler,
          derivedStores,
        })
        continue
      }

      const supportsRetentionPrune =
        Array.isArray(dataClass.capabilities) && dataClass.capabilities.includes('retention')
      if (supportsRetentionPrune && dataClass.handler) {
        entries.push({
          storeKey: `owner:${dataClass.id}`,
          kind: 'owner_prune_expired',
          moduleId: decl.moduleId,
          classId: dataClass.id,
          handler: dataClass.handler,
          derivedStores,
        })
      } else {
        entries.push({
          storeKey: `unmapped:${dataClass.id}`,
          kind: 'unmapped',
          moduleId: decl.moduleId,
          classId: dataClass.id,
          handler: dataClass.handler,
          derivedStores,
          reason: `Module "${decl.moduleId}" declares derivedStores [${derivedStores.join(', ')}] without a tenant-purge or retention pruner handler.`,
        })
      }
    }
  }

  return entries
}
