import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import {
  getPrivacyDeclarations,
  validatePrivacyDeclaration,
  type ModulePrivacyDeclaration,
  type PrivacyModuleDeclaration,
  type PrivacyTableTenantPurgeDeclaration,
  type PrivacyTenantPurgeParentLink,
} from '@open-mercato/shared/modules/privacy'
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

export type TenantPurgeParentLink = PrivacyTenantPurgeParentLink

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
  candidateKeyColumns?: ReadonlySet<string>
  foreignKeys: SnapshotForeignKeyDef[]
  conflictingModuleId?: string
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
  discriminatorScope?: Pick<
    Extract<PrivacyTableTenantPurgeDeclaration, { kind: 'discriminator_scope' }>,
    'discriminatorColumn' | 'discriminatorValue' | 'tenantColumn'
  >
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
  indexes?: { columnNames?: string[]; primary?: boolean; unique?: boolean; expression?: string; predicate?: string }[]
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
        const candidateKeyColumns = new Set(
          (rawTable.indexes ?? [])
            .filter((index) => (index.primary === true || index.unique === true)
              && index.expression == null && index.predicate == null
              && index.columnNames?.length === 1 && columns.includes(index.columnNames[0]))
            .map((index) => index.columnNames![0]),
        )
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
          byName.set(name, { name, moduleId, columns, nullableColumns, candidateKeyColumns, foreignKeys })
        } else if (existing.moduleId === moduleId) {
          // Merge columns/FKs if the same table appears in both monorepo packages and app/template snapshots.
          const mergedCols = new Set([...existing.columns, ...columns])
          for (const col of nullableColumns) existing.nullableColumns.add(col)
          existing.columns = Array.from(mergedCols).sort((a, b) => a.localeCompare(b, 'en'))
          existing.candidateKeyColumns = new Set(
            [...(existing.candidateKeyColumns ?? [])].filter((column) => candidateKeyColumns.has(column)),
          )
          if (existing.foreignKeys.length === 0 && foreignKeys.length > 0) {
            existing.foreignKeys = foreignKeys
          }
        } else {
          existing.conflictingModuleId = moduleId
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

function resolvePurgeDeclarations(
  snapshotRoots: readonly string[],
  moduleIds: ReadonlySet<string>,
  provided?: readonly ModulePrivacyDeclaration[],
): Map<string, { declaration?: PrivacyModuleDeclaration; error?: string }> {
  const sources = new Map(provided?.map((entry) => [entry.moduleId, entry]))
  const registered = new Map<string, Module>()
  if (!provided) {
    let modules: readonly Module[] = []
    try {
      modules = getModules()
    } catch {
      // The registry is optional for static inventory construction.
    }
    for (const mod of modules) {
      if (mod.privacy != null) registered.set(mod.id, mod)
    }
  }

  const result = new Map<string, { declaration?: PrivacyModuleDeclaration; error?: string }>()
  const requirePrivacy = createRequire(path.resolve('package.json'))
  for (const moduleId of moduleIds) {
    try {
      const providedDeclaration = sources.get(moduleId)
      if (providedDeclaration) {
        result.set(moduleId, { declaration: validatePrivacyDeclaration(moduleId, providedDeclaration) })
        continue
      }
      const registeredModule = registered.get(moduleId)
      if (registeredModule) {
        const [declaration] = getPrivacyDeclarations([registeredModule])
        result.set(moduleId, { declaration })
        continue
      }
      const privacyFile = snapshotRoots
        .map((root) => path.resolve(root, moduleId))
        .filter((dir) => fs.existsSync(path.join(dir, 'migrations', '.snapshot-open-mercato.json')))
        .flatMap((dir) => ['privacy.js', 'privacy.mjs', 'privacy.ts', 'privacy.mts']
          .map((filename) => path.join(dir, filename)))
        .find((file) => fs.existsSync(file))
      if (!privacyFile) continue
      const loaded = requirePrivacy(privacyFile) as { default?: unknown; privacy?: unknown } | undefined
      result.set(moduleId, {
        declaration: validatePrivacyDeclaration(moduleId, loaded?.default ?? loaded?.privacy ?? loaded),
      })
    } catch (error) {
      result.set(moduleId, { error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

function declaredPurgeRule(
  def: SnapshotTableDef,
  declaration: PrivacyTableTenantPurgeDeclaration,
  snapshotMap: ReadonlyMap<string, SnapshotTableDef>,
): Omit<TenantPurgeTableRule, 'table' | 'moduleId'> {
  if (declaration.kind === 'global' || declaration.kind === 'retained_evidence') return declaration

  const links = declaration.kind === 'discriminator_scope'
    ? declaration.extraParentLinks ?? []
    : declaration.links
  for (const link of links) {
    const parent = snapshotMap.get(link.parentTable)
    if (
      !def.columns.includes(link.column)
      || !parent?.columns.includes(link.parentColumn)
    ) {
      throw new Error(`Invalid purge parent link ${link.column} → ${link.parentTable}.${link.parentColumn}.`)
    }
    if (!parent.candidateKeyColumns?.has(link.parentColumn)) {
      throw new Error(`Purge parent link requires a single-column candidate key on ${link.parentTable}.${link.parentColumn}.`)
    }
  }

  switch (declaration.kind) {
    case 'parent_links':
      return { kind: 'explicit_parent', parentLinks: declaration.links }
    case 'nullable_tenant_fallback':
      if (!def.columns.includes('tenant_id') || !def.nullableColumns.has('tenant_id')) {
        throw new Error('Nullable tenant fallback requires a nullable tenant_id column.')
      }
      return { kind: 'tenant_column', nullTenantParentLinks: declaration.links }
    case 'discriminator_scope': {
      const { discriminatorColumn, discriminatorValue, tenantColumn } = declaration
      if (!def.columns.includes(discriminatorColumn) || !def.columns.includes(tenantColumn)) {
        throw new Error('Purge discriminator and tenant columns must exist on the snapshot table.')
      }
      return {
        kind: 'explicit_scope_column',
        discriminatorScope: { discriminatorColumn, discriminatorValue, tenantColumn },
        parentLinks: links,
      }
    }
  }
}

export function buildTenantPurgeStaticInventory(options: {
  snapshotRoots?: readonly string[]
  extraSnapshotTables?: ReadonlyArray<SnapshotTableDef>
  privacyDeclarations?: readonly ModulePrivacyDeclaration[]
} = {}): TenantPurgeStaticInventory {
  const snapshotRoots = options.snapshotRoots
    ? [...options.snapshotRoots]
    : discoverModuleSnapshotRoots()
  const snapshotMap = loadSnapshotTables(snapshotRoots)
  for (const extra of options.extraSnapshotTables ?? []) {
    snapshotMap.set(extra.name, extra)
  }

  const rules = new Map<string, TenantPurgeTableRule>()
  const declarations = resolvePurgeDeclarations(
    snapshotRoots,
    new Set(Array.from(snapshotMap.values(), (def) => def.moduleId)),
    options.privacyDeclarations,
  )
  const retainedEvidenceTables: string[] = []
  const globalTables: string[] = []
  const unmappedTables: TenantPurgeStaticInventory['unmappedTables'] = []
  const pending = new Map<string, TenantPurgeTableRule>()

  function markUnmapped(table: string, moduleId: string, reason: string): void {
    rules.set(table, { table, moduleId, kind: 'unmapped', reason })
    unmappedTables.push({ table, moduleId, reason })
  }

  for (const def of Array.from(snapshotMap.values()).sort((left, right) => left.name.localeCompare(right.name, 'en'))) {
    if (def.conflictingModuleId) {
      markUnmapped(def.name, def.moduleId, `Snapshot ownership conflicts with module "${def.conflictingModuleId}".`)
      continue
    }
    const source = declarations.get(def.moduleId)
    if (source?.error !== undefined) {
      markUnmapped(def.name, def.moduleId, source.error)
      continue
    }
    const purge = source?.declaration?.tenantPurge
    const declaration = purge && Object.hasOwn(purge, def.name) ? purge[def.name] : undefined
    const selfRefNullColumns = def.foreignKeys
      .filter((fk) => fk.referencedTableName === def.name && fk.columnNames.length === 1)
      .map((fk) => fk.columnNames[0])
      .filter((col) => def.nullableColumns.has(col))
    const base = {
      table: def.name,
      moduleId: def.moduleId,
      ...(selfRefNullColumns.length > 0 ? { selfRefNullColumns } : {}),
    }

    try {
      let rule: TenantPurgeTableRule
      if (def.name === 'tenants') {
        rule = { ...base, kind: 'tenant_root' }
      } else if (declaration) {
        rule = { ...base, ...declaredPurgeRule(def, declaration, snapshotMap) }
      } else if (def.columns.includes('tenant_id')) {
        rule = { ...base, kind: 'tenant_column' }
      } else if (def.columns.includes('organization_id')) {
        rule = { ...base, kind: 'organization_column' }
      } else {
        rule = { ...base, kind: 'fk_parent' }
      }

      if (rule.kind === 'retained_evidence') retainedEvidenceTables.push(def.name)
      if (rule.kind === 'global') globalTables.push(def.name)
      if (rule.kind === 'fk_parent' || rule.parentLinks?.length || rule.nullTenantParentLinks?.length) {
        pending.set(def.name, rule)
      } else {
        rules.set(def.name, rule)
      }
    } catch (error) {
      markUnmapped(def.name, def.moduleId, error instanceof Error ? error.message : String(error))
    }
  }

  function hasScopedParent(link: TenantPurgeParentLink): boolean {
    const parent = rules.get(link.parentTable)
    return Boolean(parent && (parent.kind === 'tenant_root' || isTenantScopedRuleKind(parent.kind)))
  }

  let progressed = true
  while (progressed && pending.size > 0) {
    progressed = false
    for (const [name, rule] of pending) {
      if (rule.kind === 'fk_parent') {
        const def = snapshotMap.get(name)!
        const links = def.foreignKeys
          .filter((fk) => fk.referencedTableName !== name
            && fk.columnNames.length === 1 && fk.referencedColumnNames.length === 1)
          .map((fk) => ({
            column: fk.columnNames[0],
            parentTable: fk.referencedTableName,
            parentColumn: fk.referencedColumnNames[0],
          }))
          .filter((link) => {
            const parent = rules.get(link.parentTable)
            return parent && isTenantScopedRuleKind(parent.kind)
          })
        if (links.length === 0) continue
        rule.parentLinks = links
      } else if (![...(rule.parentLinks ?? []), ...(rule.nullTenantParentLinks ?? [])].every(hasScopedParent)) {
        continue
      }

      rules.set(name, rule)
      pending.delete(name)
      progressed = true
    }
  }

  for (const rule of pending.values()) {
    markUnmapped(rule.table, rule.moduleId, rule.kind === 'fk_parent'
      ? 'Snapshot table has no tenant scope or tenant-scoped snapshot foreign key.'
      : 'Declared purge links have an unscoped, unresolved, or cyclic parent.')
  }

  // Pass 3: Deterministic topological deletion order (children before parents, organizations before tenants, tenants last)
  const purgeableRules = Array.from(rules.values()).filter(
    (rule) => isTenantScopedRuleKind(rule.kind) || rule.kind === 'tenant_root',
  )
  const purgeableNames = new Set(purgeableRules.map((r) => r.table))
  // Directed edge child -> parent means child must be deleted BEFORE parent.
  const childToParents = new Map<string, Set<string>>()
  const nullableEdges: { child: string; parent: string; column: string }[] = []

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
      const column = fk.columnNames[0]
      if (fk.deleteRule === 'set null' && fk.columnNames.length === 1 && def?.nullableColumns.has(column)
        && column !== 'tenant_id' && column !== 'organization_id'
        && column !== rule.discriminatorScope?.discriminatorColumn && column !== rule.discriminatorScope?.tenantColumn
        && ![...(rule.parentLinks ?? []), ...(rule.nullTenantParentLinks ?? [])].some((link) => link.column === column)) {
        nullableEdges.push({ child: rule.table, parent: ref, column })
      } else {
        parents.add(ref)
      }
    }
  }

  function reachesRule(start: string, target: string): boolean {
    const visited = new Set<string>()
    const candidates = [start]
    while (candidates.length > 0) {
      const current = candidates.pop()!
      if (current === target) return true
      if (visited.has(current)) continue
      visited.add(current)
      candidates.push(...(childToParents.get(current) ?? []))
    }
    return false
  }

  for (const { child, parent, column } of nullableEdges) {
    const parents = childToParents.get(child)!
    if (parents.has(parent)) continue
    if (reachesRule(parent, child)) {
      const rule = rules.get(child)!
      rule.cycleBreakNullColumns = [...new Set([...(rule.cycleBreakNullColumns ?? []), column])].sort((a, b) => a.localeCompare(b, 'en'))
    } else {
      parents.add(parent)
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

  for (const [name, remainingParents] of indegree) {
    if (remainingParents === 0) continue
    const rule = rules.get(name)!
    const declaredLinks = rule.kind === 'fk_parent'
      ? []
      : [...(rule.parentLinks ?? []), ...(rule.nullTenantParentLinks ?? [])]
    if (declaredLinks.some((link) => reachesRule(link.parentTable, name))) {
      markUnmapped(name, rule.moduleId, 'Declared purge link creates a deletion cycle without a nullable FK breaker.')
      purgeableNames.delete(name)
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
  const connection = em.fork().getConnection()
  const rows = (await connection.execute(
      `select c.table_name as "tableName", c.column_name as "columnName",
              attribute.atttypid::text as "typeOid", attribute.attcollation::text as "collationOid",
              (relation.relkind = 'p' or exists (
                select 1 from pg_catalog.pg_inherits inheritance
                where relation.oid in (inheritance.inhparent, inheritance.inhrelid)
              )) as "multiRelation"
       from information_schema.columns c
       join information_schema.tables t
         on t.table_schema = c.table_schema and t.table_name = c.table_name
       join pg_catalog.pg_class relation
         on relation.oid = pg_catalog.to_regclass(pg_catalog.format('%I.%I', c.table_schema, c.table_name))
       join pg_catalog.pg_attribute attribute
         on attribute.attrelid = relation.oid and attribute.attname = c.column_name
       where c.table_schema = 'public'
         and t.table_type = 'BASE TABLE'
       order by c.table_name asc, c.ordinal_position asc`,
    )) as Array<{ tableName: string; columnName: string; typeOid: string; collationOid: string; multiRelation: boolean }>

  const multiRelationTables = new Set<string>()
  const unsupportedIdentifierTables = new Set<string>()
  const columnComparisons = new Map<string, { typeOid: string; collationOid: string }>()
  const liveTableSet = new Set<string>()
  const liveTableColumns = new Map<string, Set<string>>()

  for (const row of rows) {
    const tableName = typeof row.tableName === 'string' ? row.tableName : ''
    const columnName = typeof row.columnName === 'string' ? row.columnName : ''
    if (!tableName) continue
    if (!SQL_IDENT_RE.test(tableName)) {
      unsupportedIdentifierTables.add(tableName)
      continue
    }
    liveTableSet.add(tableName)
    if (row.multiRelation) multiRelationTables.add(tableName)
    let cols = liveTableColumns.get(tableName)
    if (!cols) {
      cols = new Set<string>()
      liveTableColumns.set(tableName, cols)
    }
    if (columnName && SQL_IDENT_RE.test(columnName)) {
      cols.add(columnName)
      columnComparisons.set(`${tableName}.${columnName}`, row)
    }
  }

  const outsideInventoryTables: TenantPurgeTableRule[] = []
  const unmappedLiveTables: Array<{ table: string; reason: string }> = []

  const invalidRules = new Map<string, string>()
  for (const table of multiRelationTables) {
    invalidRules.set(table, 'Tenant purge does not support partitioned or inherited relations.')
  }
  for (const table of Array.from(unsupportedIdentifierTables).sort((a, b) => a.localeCompare(b, 'en'))) {
    invalidRules.set(table, 'Live database table uses an unsupported identifier format for tenant purge.')
  }

  for (const tableName of Array.from(liveTableSet).sort((a, b) => a.localeCompare(b, 'en'))) {
    if (invalidRules.has(tableName) || staticInventory.tables.has(tableName)) continue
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

  const liveRules = staticInventory.deletionOrder.filter((rule) => liveTableSet.has(rule.table))
  const linksFor = (rule: TenantPurgeTableRule) => [
    ...(rule.parentLinks ?? []), ...(rule.nullTenantParentLinks ?? []),
  ]
  for (const rule of liveRules) {
    if (invalidRules.has(rule.table)) continue
    const requiredColumns = [
      ...(rule.selfRefNullColumns ?? []),
      ...(rule.cycleBreakNullColumns ?? []),
      ...linksFor(rule).map((link) => link.column),
    ]
    switch (rule.kind) {
      case 'tenant_root':
        requiredColumns.push('id')
        break
      case 'tenant_column':
        requiredColumns.push('tenant_id')
        break
      case 'organization_column':
        requiredColumns.push('organization_id')
        break
      case 'explicit_scope_column': {
        const scope = rule.discriminatorScope!
        requiredColumns.push(scope.discriminatorColumn, scope.tenantColumn)
        break
      }
    }
    const missingColumn = requiredColumns.find((column) => !liveTableColumns.get(rule.table)?.has(column))
    if (missingColumn) {
      invalidRules.set(rule.table, `Purge rule requires live column ${rule.table}.${missingColumn}.`)
      continue
    }
    for (const link of linksFor(rule)) {
      if (!liveTableColumns.get(link.parentTable)?.has(link.parentColumn)) {
        invalidRules.set(rule.table, `Purge parent link requires live column ${link.parentTable}.${link.parentColumn}.`)
        break
      }
    }
  }

  const liveLinks = liveRules
    .filter((rule) => !invalidRules.has(rule.table))
    .flatMap((rule) => linksFor(rule).map((link) => ({ rule, link })))

  if (liveLinks.length > 0) {
    const candidateKeys = (await connection.execute(
      `select relation.relname as "tableName", attribute.attname as "columnName"
       from pg_catalog.pg_index idx
       join pg_catalog.pg_class relation on relation.oid = idx.indrelid
       join pg_catalog.pg_namespace ns on ns.oid = relation.relnamespace
       join pg_catalog.pg_attribute attribute
         on attribute.attrelid = relation.oid and attribute.attnum = idx.indkey[0]
       join pg_catalog.pg_opclass opclass on opclass.oid = idx.indclass[0]
       join pg_catalog.pg_namespace opclass_ns on opclass_ns.oid = opclass.opcnamespace
       join pg_catalog.pg_am access_method on access_method.oid = opclass.opcmethod
       where ns.nspname = 'public'
         and access_method.amname = 'btree'
         and opclass.opcdefault and opclass_ns.nspname = 'pg_catalog'
         and idx.indcollation[0] = attribute.attcollation
         and idx.indisunique and idx.indisvalid and idx.indisready and idx.indislive
         and idx.indnkeyatts = 1 and idx.indpred is null and idx.indexprs is null`,
    )) as Array<{ tableName: string; columnName: string }>
    const keyNames = new Set(candidateKeys.map(({ tableName, columnName }) => `${tableName}.${columnName}`))
    for (const { rule, link } of liveLinks) {
      const keyName = `${link.parentTable}.${link.parentColumn}`
      const childName = `${rule.table}.${link.column}`
      const child = columnComparisons.get(childName)
      const parent = columnComparisons.get(keyName)
      if (!child?.typeOid || !child.collationOid || child.typeOid !== parent?.typeOid || child.collationOid !== parent?.collationOid) {
        invalidRules.set(rule.table, `Purge parent link requires matching live types and collations on ${childName} and ${keyName}.`)
      } else if (!keyNames.has(keyName)) {
        invalidRules.set(rule.table, `Purge parent link requires a compatible live single-column candidate key on ${keyName}.`)
      }
    }
  }

  let propagated = true
  while (propagated) {
    propagated = false
    for (const rule of liveRules) {
      if (invalidRules.has(rule.table)) continue
      const invalidParent = linksFor(rule).find((link) => invalidRules.has(link.parentTable))
      if (invalidParent) {
        invalidRules.set(rule.table, `Purge parent ${invalidParent.parentTable} has an invalid live rule: ${invalidRules.get(invalidParent.parentTable)}`)
        propagated = true
      }
    }
  }
  for (const [table, reason] of invalidRules) {
    unmappedLiveTables.push({ table, reason })
    liveTableSet.delete(table)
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
  if (context.liveTableSet && !context.liveTableSet.has(rule.table)) {
    return { sql: '1 = 0', params: [], empty: true }
  }
  if (depth > 8) {
    throw new Error(`[privacy:tenant_purge] Parent rule recursion limit exceeded for table "${rule.table}"`)
  }

  const qualifier = depth === 0 ? quoteSqlIdent(rule.table) : `"purge-parent-${depth}"`
  const parentAlias = `"purge-parent-${depth + 1}"`
  const column = (name: string) => `${qualifier}.${quoteSqlIdent(name)}`

  switch (rule.kind) {
    case 'tenant_root':
      return {
        sql: `${column('id')} = ?`,
        params: [context.tenantId],
      }

    case 'outside_inventory':
      if (rule.outsideScopeColumn === 'organization_id') {
        if (context.organizationIds.length === 0) {
          return { sql: '1 = 0', params: [], empty: true }
        }
        const placeholders = context.organizationIds.map(() => '?').join(', ')
        return {
          sql: `${column('organization_id')} in (${placeholders})`,
          params: [...context.organizationIds],
        }
      }
      return {
        sql: `${column('tenant_id')} = ?`,
        params: [context.tenantId],
      }

    case 'tenant_column': {
      const clauses: string[] = [`${column('tenant_id')} = ?`]
      const params: unknown[] = [context.tenantId]
      for (const link of rule.nullTenantParentLinks ?? []) {
        if (context.liveTableSet && !context.liveTableSet.has(link.parentTable)) continue
        const parentRule = allRules.get(link.parentTable)
        if (!parentRule) continue
        const parentPred = buildTenantScopedPredicate(parentRule, allRules, context, depth + 1)
        if (parentPred.empty) continue
        clauses.push(
          `(${column('tenant_id')} is null and ${column(link.column)} in (select ${parentAlias}.${quoteSqlIdent(link.parentColumn)} from only public.${quoteSqlIdent(link.parentTable)} as ${parentAlias} where ${parentPred.sql}))`,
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
        sql: `${column('organization_id')} in (${placeholders})`,
        params: [...context.organizationIds],
      }
    }

    case 'explicit_scope_column':
    case 'fk_parent':
    case 'explicit_parent': {
      const clauses: string[] = []
      const params: unknown[] = []
      if (rule.kind === 'explicit_scope_column') {
        const scope = rule.discriminatorScope
        if (!scope) throw new Error(`[privacy:tenant_purge] Missing discriminator scope for "${rule.table}"`)
        clauses.push(`(${column(scope.discriminatorColumn)} = ? and ${column(scope.tenantColumn)} = ?)`)
        params.push(scope.discriminatorValue, context.tenantId)
      }
      for (const link of rule.parentLinks ?? []) {
        if (context.liveTableSet && !context.liveTableSet.has(link.parentTable)) continue
        const parentRule = allRules.get(link.parentTable)
        if (!parentRule) continue
        const parentPred = buildTenantScopedPredicate(parentRule, allRules, context, depth + 1)
        if (parentPred.empty) continue
        clauses.push(
          `${column(link.column)} in (select ${parentAlias}.${quoteSqlIdent(link.parentColumn)} from only public.${quoteSqlIdent(link.parentTable)} as ${parentAlias} where ${parentPred.sql})`,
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
