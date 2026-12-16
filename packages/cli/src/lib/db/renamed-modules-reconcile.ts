import {
  RENAMED_MODULES,
  mapRenamedFeatureId,
  mapRenamedFeatureList,
  type RenamedModule,
  type RenamedModuleManifest,
} from '@open-mercato/shared/lib/modules/renamed-modules'

export type ReconcileQueryResult = { rows: Record<string, unknown>[]; rowCount?: number | null }

export type ReconcileClient = {
  query: (sql: string, params?: unknown[]) => Promise<ReconcileQueryResult>
}

export type FeatureStore = {
  table: string
  column: string
  shape: 'array' | 'scalar'
  cast: 'jsonb' | 'text'
}

export const FEATURE_STORES: readonly FeatureStore[] = Object.freeze([
  { table: 'role_acls', column: 'features_json', shape: 'array', cast: 'jsonb' },
  { table: 'user_acls', column: 'features_json', shape: 'array', cast: 'jsonb' },
  { table: 'customer_role_acls', column: 'features_json', shape: 'array', cast: 'jsonb' },
  { table: 'customer_user_acls', column: 'features_json', shape: 'array', cast: 'jsonb' },
  { table: 'workflow_definitions', column: 'granted_features', shape: 'array', cast: 'jsonb' },
  { table: 'agent_delegation_grants', column: 'scopes', shape: 'array', cast: 'jsonb' },
  { table: 'inbox_proposal_actions', column: 'required_feature', shape: 'scalar', cast: 'text' },
  { table: 'scheduled_jobs', column: 'require_feature', shape: 'scalar', cast: 'text' },
])

export const ROLE_FEATURES_LEDGER = Object.freeze({ moduleId: 'auth', name: 'default_role_features_applied' })

export const MODULE_RENAME_LOCK_KEY = 'open-mercato:module-id-rename'

export type ReconcileReport = {
  from: string
  to: string
  migrationTable: 'renamed' | 'merged' | 'absent' | 'current'
  migrationRowsCopied: number
  moduleConfigsMoved: number
  moduleConfigsConflicting: number
  roleFeatureLedgerRows: number
  featureRows: Record<string, number>
}

export type ReconcileOptions = {
  enabledModuleIds: readonly string[]
  manifest?: RenamedModuleManifest
  dryRun?: boolean
  log?: (message: string) => void
  warn?: (message: string) => void
}

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/

function identifier(name: string): string {
  if (!IDENTIFIER_PATTERN.test(name)) throw new Error(`[internal] Unsafe SQL identifier: ${name}`)
  return `"${name}"`
}

export function migrationTableName(moduleId: string): string {
  return `mikro_orm_migrations_${moduleId.replace(/[^a-z0-9_]/gi, '_')}`
}

export function selectApplicableRenames(enabledModuleIds: readonly string[], manifest: RenamedModuleManifest): RenamedModule[] {
  const enabled = new Set(enabledModuleIds)
  return manifest.filter((rename) => enabled.has(rename.to))
}

async function relationExists(client: ReconcileClient, name: string): Promise<boolean> {
  const result = await client.query('select to_regclass($1) is not null as "exists"', [name])
  return result.rows[0]?.exists === true
}

async function reconcileMigrationTable(
  client: ReconcileClient,
  rename: RenamedModule,
  report: ReconcileReport,
  dryRun: boolean,
): Promise<void> {
  const legacy = migrationTableName(rename.from)
  const current = migrationTableName(rename.to)
  const legacyExists = await relationExists(client, legacy)
  const currentExists = await relationExists(client, current)
  if (!legacyExists) {
    report.migrationTable = currentExists ? 'current' : 'absent'
    return
  }
  if (!currentExists) {
    report.migrationTable = 'renamed'
    if (dryRun) return
    await client.query(`alter table ${identifier(legacy)} rename to ${identifier(current)}`)
    if (await relationExists(client, `${legacy}_id_seq`)) {
      if (!(await relationExists(client, `${current}_id_seq`))) {
        await client.query(`alter sequence ${identifier(`${legacy}_id_seq`)} rename to ${identifier(`${current}_id_seq`)}`)
      }
    }
    return
  }
  report.migrationTable = 'merged'
  const missing = await client.query(
    `select count(*)::int as "count" from ${identifier(legacy)} legacy where not exists (select 1 from ${identifier(current)} current_rows where current_rows.name = legacy.name)`,
  )
  report.migrationRowsCopied = Number(missing.rows[0]?.count ?? 0)
  if (dryRun || report.migrationRowsCopied === 0) return
  await client.query(
    `insert into ${identifier(current)} (name, executed_at) select legacy.name, legacy.executed_at from ${identifier(legacy)} legacy where not exists (select 1 from ${identifier(current)} current_rows where current_rows.name = legacy.name) order by legacy.id`,
  )
}

async function reconcileModuleConfigs(
  client: ReconcileClient,
  rename: RenamedModule,
  report: ReconcileReport,
  dryRun: boolean,
): Promise<void> {
  if (!(await relationExists(client, 'module_configs'))) return
  const conflictPredicate =
    'exists (select 1 from "module_configs" current_rows where current_rows.module_id = $2 and current_rows.name = legacy.name and current_rows.tenant_id is not distinct from legacy.tenant_id)'
  const counts = await client.query(
    `select count(*) filter (where not ${conflictPredicate})::int as "movable", count(*) filter (where ${conflictPredicate})::int as "conflicting" from "module_configs" legacy where legacy.module_id = $1`,
    [rename.from, rename.to],
  )
  report.moduleConfigsMoved = Number(counts.rows[0]?.movable ?? 0)
  report.moduleConfigsConflicting = Number(counts.rows[0]?.conflicting ?? 0)
  if (dryRun || report.moduleConfigsMoved === 0) return
  await client.query(
    `update "module_configs" legacy set module_id = $2 where legacy.module_id = $1 and not ${conflictPredicate}`,
    [rename.from, rename.to],
  )
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export function rewriteRoleFeaturesLedger(value: unknown, manifest: RenamedModuleManifest): Record<string, Record<string, string[]>> | null {
  const parsed = parseJsonValue(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const ledger = parsed as Record<string, unknown>
  let changed = false
  const next: Record<string, Record<string, string[]>> = {}
  for (const [moduleId, roles] of Object.entries(ledger)) {
    if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return null
    const rename = manifest.find((candidate) => candidate.from === moduleId)
    const targetId = rename ? rename.to : moduleId
    if (rename) changed = true
    const target = next[targetId] ?? {}
    for (const [roleName, features] of Object.entries(roles as Record<string, unknown>)) {
      if (!isStringArray(features)) return null
      const mapped = mapRenamedFeatureList([...(target[roleName] ?? []), ...features], manifest)
      if (mapped.join('\u0000') !== features.join('\u0000')) changed = true
      target[roleName] = mapped
    }
    next[targetId] = target
  }
  return changed ? next : null
}

async function reconcileRoleFeatureLedger(
  client: ReconcileClient,
  manifest: RenamedModuleManifest,
  dryRun: boolean,
): Promise<number> {
  if (!(await relationExists(client, 'module_configs'))) return 0
  const rows = await client.query(
    'select id, value_json from "module_configs" where module_id = $1 and name = $2 for update',
    [ROLE_FEATURES_LEDGER.moduleId, ROLE_FEATURES_LEDGER.name],
  )
  let updated = 0
  for (const row of rows.rows) {
    const next = rewriteRoleFeaturesLedger(row.value_json, manifest)
    if (!next) continue
    updated += 1
    if (dryRun) continue
    await client.query('update "module_configs" set value_json = $2::jsonb where id = $1', [row.id, JSON.stringify(next)])
  }
  return updated
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

export function featurePatterns(manifest: RenamedModuleManifest): string[] {
  return manifest.flatMap((rename) => {
    const escaped = escapeLikePattern(rename.from)
    return [escaped, `${escaped}.%`]
  })
}

async function reconcileFeatureStore(
  client: ReconcileClient,
  store: FeatureStore,
  manifest: RenamedModuleManifest,
  dryRun: boolean,
): Promise<number> {
  if (!(await relationExists(client, store.table))) return 0
  const table = identifier(store.table)
  const column = identifier(store.column)
  const patterns = featurePatterns(manifest)
  if (store.shape === 'scalar') {
    const rows = await client.query(
      `select id, ${column} as "feature" from ${table} where ${column} like any($1::text[]) for update`,
      [patterns],
    )
    let updated = 0
    for (const row of rows.rows) {
      const feature = typeof row.feature === 'string' ? row.feature : null
      if (!feature) continue
      const next = mapRenamedFeatureId(feature, manifest)
      if (next === feature) continue
      updated += 1
      if (!dryRun) await client.query(`update ${table} set ${column} = $2 where id = $1`, [row.id, next])
    }
    return updated
  }
  const rows = await client.query(
    `select id, ${column} as "features" from ${table} where ${column} is not null and json_typeof(${column}::json) = 'array' and exists (select 1 from json_array_elements_text(${column}::json) as feature(value) where feature.value like any($1::text[])) for update`,
    [patterns],
  )
  let updated = 0
  for (const row of rows.rows) {
    const features = parseJsonValue(row.features)
    if (!isStringArray(features)) continue
    const next = mapRenamedFeatureList(features, manifest)
    if (next.join('\u0000') === features.join('\u0000')) continue
    updated += 1
    if (!dryRun) {
      await client.query(`update ${table} set ${column} = $2::${store.cast} where id = $1`, [row.id, JSON.stringify(next)])
    }
  }
  return updated
}

export async function reconcileRenamedModules(client: ReconcileClient, options: ReconcileOptions): Promise<ReconcileReport[]> {
  const manifest = options.manifest ?? RENAMED_MODULES
  const renames = selectApplicableRenames(options.enabledModuleIds, manifest)
  if (renames.length === 0) return []
  const dryRun = options.dryRun === true
  const reports: ReconcileReport[] = []
  await client.query('begin')
  try {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [MODULE_RENAME_LOCK_KEY])
    for (const rename of renames) {
      const report: ReconcileReport = {
        from: rename.from,
        to: rename.to,
        migrationTable: 'absent',
        migrationRowsCopied: 0,
        moduleConfigsMoved: 0,
        moduleConfigsConflicting: 0,
        roleFeatureLedgerRows: 0,
        featureRows: {},
      }
      await reconcileMigrationTable(client, rename, report, dryRun)
      await reconcileModuleConfigs(client, rename, report, dryRun)
      reports.push(report)
    }
    const ledgerRows = await reconcileRoleFeatureLedger(client, renames, dryRun)
    const featureRows: Record<string, number> = {}
    for (const store of FEATURE_STORES) {
      const count = await reconcileFeatureStore(client, store, renames, dryRun)
      if (count > 0) featureRows[`${store.table}.${store.column}`] = count
    }
    for (const report of reports) {
      report.roleFeatureLedgerRows = ledgerRows
      report.featureRows = featureRows
    }
    await client.query(dryRun ? 'rollback' : 'commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  }
  for (const report of reports) {
    if (report.migrationTable === 'merged') {
      options.warn?.(
        `[module-rename] Both ${migrationTableName(report.from)} and ${migrationTableName(report.to)} exist; copied ${report.migrationRowsCopied} missing migration record(s) and kept the legacy table.`,
      )
    }
    if (report.moduleConfigsConflicting > 0) {
      options.warn?.(
        `[module-rename] ${report.moduleConfigsConflicting} module_configs row(s) of "${report.from}" already exist under "${report.to}"; the "${report.to}" rows were kept and the legacy rows left in place.`,
      )
    }
    options.log?.(
      `[module-rename] ${report.from} -> ${report.to}${dryRun ? ' (dry run)' : ''}: migration table ${report.migrationTable}, ${report.moduleConfigsMoved} module_configs row(s), ${report.roleFeatureLedgerRows} role feature ledger row(s), feature rows ${JSON.stringify(report.featureRows)}`,
    )
  }
  return reports
}
