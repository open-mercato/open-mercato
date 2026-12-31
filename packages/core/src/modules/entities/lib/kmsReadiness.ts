import {
  decryptEntityFieldWithAesGcm,
  decryptWithAesGcm,
  isEncryptedPayloadShape,
  looksLikeEncryptedPayload,
  type AesGcmAadContext,
} from '@open-mercato/shared/lib/encryption/aes'
import {
  KMS_READINESS_SOURCE_DI_PREFIX,
  StrictVaultKeyError,
  createDerivedKeyReader,
  createStrictVaultKeyReader,
  isDekKey,
  isStrictVaultKeyError,
  resolveDerivedKeySecret,
  resolveKmsDriverSettings,
  type DerivedSecret,
  type KmsReadinessClass,
  type KmsReadinessQueryExecutor,
  type KmsReadinessScanEvent,
  type KmsReadinessSource,
  type KmsReadinessSourceContext,
  type StrictVaultKeyReader,
  type StrictVaultKeyReaderSettings,
} from '@open-mercato/shared/lib/encryption/kmsReadiness'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { resolveReadDeks, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { getDatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { isKmsDriverError } from '@open-mercato/shared/lib/encryption/kms-driver'

export type KmsReadinessVerdict = 'READY' | 'NOT READY' | 'INCOMPLETE' | 'PARTIAL'

export type KmsReadinessTenantStatus = 'absent' | 'key_deleted' | 'invalid_key'

export type KmsReadinessBucket = {
  tenantKey: string
  store: string
  entityId: string | null
  vault: number
  fallback_only: number
  neither: number
  reindex_needed: number
}

export type KmsReadinessIncompleteItem = {
  store: string
  reason: string
}

export type KmsReadinessDeadDataItem = {
  store: string
  count: number
  reason: string
}

export type KmsReadinessRemediationItem = {
  category:
    | 'rotate_tenant'
    | 'rotate_system'
    | 'reindex'
    | 'missing_map'
    | 'manual_repair'
    | 'key_deleted'
    | 'invalid_key'
    | 'neither'
  store: string
  count: number
  tenantId?: string | null
  detail?: string
}

export type KmsReadinessResult = {
  verdict: KmsReadinessVerdict
  exitCode: 0 | 1
  rowsScanned: number
  vaultAddr: string | null
  mountPath: string | null
  derivedSecretSource: DerivedSecret['envName'] | null
  warnings: string[]
  tenantStatuses: Record<string, KmsReadinessTenantStatus>
  buckets: KmsReadinessBucket[]
  incomplete: KmsReadinessIncompleteItem[]
  deadData: KmsReadinessDeadDataItem[]
  remediations: KmsReadinessRemediationItem[]
  abortReason?: string
}

export type DiscoveredColumn = {
  columnName: string
  udtName: string
}

export type DiscoveredTable = {
  schemaName: string
  tableName: string
  pkColumns: string[]
  hasTenantId: boolean
  metaColumns: string[]
  columns: DiscoveredColumn[]
}

export type EntityTableMetadata = {
  schemaName: string
  tableName: string
  entityId: string
  encryptedColumns: ReadonlySet<string>
}

export type KmsReadinessRunOptions = {
  query: KmsReadinessQueryExecutor
  tenantId?: string | null
  batchSize?: number
  loadedModuleIds: ReadonlyArray<string>
  entityMetadata: ReadonlyArray<EntityTableMetadata>
  systemScopedEntityIds: ReadonlySet<string>
  sources?: ReadonlyArray<KmsReadinessSource>
  pgvectorSchema?: string
  pgvectorTable?: string
  env?: Record<string, string | undefined>
  /** Test seam overrides */
  resolveVaultSettings?: () => Promise<StrictVaultKeyReaderSettings>
  createVaultReader?: (settings: StrictVaultKeyReaderSettings) => StrictVaultKeyReader
  resolveDerivedSecret?: () => DerivedSecret | null
  createDerivedReader?: (secret: string, opts: { alreadyNormalized: boolean }) => KmsService
  encryptionEnabled?: () => boolean
  onProgress?: (message: string) => void
  now?: () => Date
}

export const VAULT_DRIVER_ID = 'open-mercato/vault'
const DEFAULT_VAULT_MOUNT_PATH = 'secret/data'
const DEFAULT_PGVECTOR_SCHEMA = 'public'
const DEFAULT_PGVECTOR_TABLE = 'vector_search'
const MAX_JSON_DEPTH = 64

export function isSealedEnvelope(value: unknown): boolean {
  return looksLikeEncryptedPayload(value) && isEncryptedPayloadShape(value)
}

export function quotePgIdentifier(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

export function normalizeMountPath(raw: string | undefined): string {
  const value = (raw ?? '')
    .trim()
    .replace(/(?:^['"]|['"]$)/g, '')
    .replace(/^\/+|\/+$/g, '')
  return value || DEFAULT_VAULT_MOUNT_PATH
}

function normalizeEnvSecret(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

export function parsePgTextArray(raw: unknown): string[] {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string')
  if (typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (trimmed === '{}' || trimmed === '') return []
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return []
  const inner = trimmed.slice(1, -1)
  const result: string[] = []
  let current = ''
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inQuotes) {
      if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      result.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  result.push(current)
  return result
}

function normalizeQualifiedTable(table: string, defaultSchema = 'public'): string {
  const trimmed = table.trim()
  if (trimmed.includes('.')) return trimmed.toLowerCase()
  return `${defaultSchema.toLowerCase()}.${trimmed.toLowerCase()}`
}

function sanitizeModuleIdForMigrationTable(moduleId: string): string {
  return moduleId.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase()
}

export function buildOperationalWarnings(
  env: Record<string, string | undefined>,
  mountPath: string,
): string[] {
  const warnings: string[] = []
  const implicitMount = normalizeMountPath(env.VAULT_KV_PATH)
  const driverMount = normalizeMountPath(mountPath)
  if (implicitMount !== driverMount) {
    warnings.push(
      `Warning: implicit VAULT_KV_PATH ("${implicitMount}") differs from resolved driver mountPath ("${driverMount}"). Verify that both profiles target the same Vault KV v2 mount.`,
    )
  }
  if (!normalizeEnvSecret(env.LOOKUP_HASH_PEPPER)) {
    const pepperSource = normalizeEnvSecret(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY)
      ? 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
      : normalizeEnvSecret(env.TENANT_DATA_ENCRYPTION_KEY)
        ? 'TENANT_DATA_ENCRYPTION_KEY'
        : null
    if (pepperSource) {
      warnings.push(
        `Warning: LOOKUP_HASH_PEPPER is unset, so lookup hashes use ${pepperSource} as pepper. Removing ${pepperSource} after switching OM_KMS_DRIVER breaks lookups such as sign-in by email even when every value is Vault-sealed.`,
      )
    }
  }
  if (normalizeEnvSecret(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY)) {
    warnings.push(
      'Warning: checkout and backups still read TENANT_DATA_ENCRYPTION_FALLBACK_KEY; keep it configured where those features are used.',
    )
  }
  warnings.push(
    'Warning: drain any pending background queue jobs before switching OM_KMS_DRIVER (queue payloads are not scanned, so fallback-sealed jobs would fail to open after the switch).',
  )
  return warnings
}

export function buildOwnedAndMigrationTables(options: {
  loadedModuleIds: ReadonlyArray<string>
  entityMetadata: ReadonlyArray<EntityTableMetadata>
  sources: ReadonlyArray<KmsReadinessSource>
  pgvectorSchema: string
  pgvectorTable: string
}): {
  ownedTables: Set<string>
  migrationAllowlist: Set<string>
  derivedCopyTables: Set<string>
} {
  const ownedTables = new Set<string>()
  for (const meta of options.entityMetadata) {
    ownedTables.add(`${meta.schemaName.toLowerCase()}.${meta.tableName.toLowerCase()}`)
  }
  const declarations = getDatabaseModuleDeclarations()
  for (const decl of declarations.values()) {
    for (const table of decl.storageTables ?? []) {
      ownedTables.add(`${(table.schema || 'public').toLowerCase()}.${table.table.toLowerCase()}`)
    }
  }
  const derivedCopyTables = new Set<string>([
    'public.entity_indexes',
    `${options.pgvectorSchema.toLowerCase()}.${options.pgvectorTable.toLowerCase()}`,
  ])
  for (const source of options.sources) {
    for (const table of source.ownsTables) {
      ownedTables.add(normalizeQualifiedTable(table))
    }
    for (const table of source.derivedCopyTables ?? []) {
      derivedCopyTables.add(normalizeQualifiedTable(table))
    }
  }

  const migrationAllowlist = new Set<string>(['public.mikro_orm_migrations'])
  for (const moduleId of options.loadedModuleIds) {
    migrationAllowlist.add(`public.mikro_orm_migrations_${sanitizeModuleIdForMigrationTable(moduleId)}`)
  }
  if (options.loadedModuleIds.includes('search')) {
    migrationAllowlist.add(`${options.pgvectorSchema.toLowerCase()}.${options.pgvectorTable.toLowerCase()}_migrations`)
  }

  return { ownedTables, migrationAllowlist, derivedCopyTables }
}

function createFailedSourcePlaceholder(key: string, reason: string): KmsReadinessSource {
  return {
    id: key,
    ownsTables: [],
    async *scan(): AsyncIterable<KmsReadinessScanEvent> {
      yield {
        kind: 'incomplete',
        store: key,
        reason,
      }
    },
  }
}

export function discoverKmsReadinessSourcesFromContainer(container: {
  registrations?: Record<string, unknown>
  resolve?: (name: string, opts?: { allowUnregistered?: boolean }) => unknown
}): KmsReadinessSource[] {
  if (!container?.registrations) return []
  const sources: KmsReadinessSource[] = []
  const keys = Object.keys(container.registrations)
    .filter((key) => key.startsWith(KMS_READINESS_SOURCE_DI_PREFIX))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (keys.length === 0) return sources
  if (typeof container.resolve !== 'function') {
    for (const key of keys) {
      sources.push(
        createFailedSourcePlaceholder(
          key,
          'Registered readiness source could not be resolved: container.resolve is unavailable',
        ),
      )
    }
    return sources
  }
  for (const key of keys) {
    let resolved: unknown
    try {
      resolved = container.resolve(key, { allowUnregistered: true })
    } catch (error) {
      sources.push(
        createFailedSourcePlaceholder(
          key,
          `Registered readiness source failed to resolve: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      continue
    }
    if (!resolved || typeof resolved !== 'object') {
      sources.push(
        createFailedSourcePlaceholder(
          key,
          'Registered readiness source resolved to an invalid value (expected KmsReadinessSource object)',
        ),
      )
      continue
    }
    const candidate = resolved as KmsReadinessSource
    if (
      typeof candidate.id === 'string'
      && candidate.id.trim().length > 0
      && Array.isArray(candidate.ownsTables)
      && typeof candidate.scan === 'function'
    ) {
      sources.push(candidate)
    } else {
      sources.push(
        createFailedSourcePlaceholder(
          key,
          'Registered readiness source resolved to an invalid KmsReadinessSource shape',
        ),
      )
    }
  }
  return sources
}

async function discoverSchemaTables(query: KmsReadinessQueryExecutor): Promise<DiscoveredTable[]> {
  const tableRows = await query(`
    SELECT n.nspname AS schema_name,
           c.relname AS table_name,
           (
             SELECT array_agg(a.attname ORDER BY u.ord)
             FROM pg_catalog.pg_constraint con
             CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.attnum
             WHERE con.conrelid = c.oid AND con.contype = 'p'
           ) AS pk_columns,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = 'tenant_id'
           ) AS has_tenant_id,
           (
             SELECT array_agg(a.attname)
             FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
               AND a.attname IN ('entity_type', 'entity_id', 'module_id', 'name', 'expires_at', 'deleted_at', 'organization_id', 'key')
           ) AS meta_columns
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
    ORDER BY n.nspname, c.relname
  `)

  const columnRows = await query(`
    SELECT n.nspname AS schema_name,
           c.relname AS table_name,
           a.attname AS column_name,
           t.typname AS udt_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE c.relkind = 'r'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND t.typname IN ('text', 'varchar', 'bpchar', '_text', '_varchar', '_bpchar', 'json', 'jsonb')
    ORDER BY n.nspname, c.relname, a.attnum
  `)

  const columnsByTable = new Map<string, DiscoveredColumn[]>()
  for (const row of columnRows) {
    const schemaName = String(row.schema_name)
    const tableName = String(row.table_name)
    const key = `${schemaName.toLowerCase()}.${tableName.toLowerCase()}`
    const list = columnsByTable.get(key) ?? []
    list.push({ columnName: String(row.column_name), udtName: String(row.udt_name) })
    columnsByTable.set(key, list)
  }

  return tableRows.map((row) => {
    const schemaName = String(row.schema_name)
    const tableName = String(row.table_name)
    const key = `${schemaName.toLowerCase()}.${tableName.toLowerCase()}`
    return {
      schemaName,
      tableName,
      pkColumns: parsePgTextArray(row.pk_columns),
      hasTenantId: Boolean(row.has_tenant_id),
      metaColumns: parsePgTextArray(row.meta_columns),
      columns: columnsByTable.get(key) ?? [],
    }
  })
}

function isRowExpiredOrDeleted(row: Record<string, unknown>, now: Date): boolean {
  if (row.deleted_at != null && row.deleted_at !== '') return true
  if (row.expires_at != null && row.expires_at !== '') {
    const expires = row.expires_at instanceof Date ? row.expires_at : new Date(String(row.expires_at))
    if (!Number.isNaN(expires.getTime()) && expires.getTime() < now.getTime()) return true
  }
  return false
}

function resolveRowKeyId(params: {
  table: DiscoveredTable
  qualifiedKey: string
  row: Record<string, unknown>
  entityMeta: EntityTableMetadata | undefined
  systemScopedEntityIds: ReadonlySet<string>
  pgvectorKey: string
  jsonTopLevelKey?: string
}): string | null {
  const tenantId = typeof params.row.tenant_id === 'string' && params.row.tenant_id.trim()
    ? params.row.tenant_id.trim()
    : null
  const tableLower = params.table.tableName.toLowerCase()

  if (tableLower === 'entity_indexes' && params.qualifiedKey === 'public.entity_indexes') {
    if (params.jsonTopLevelKey && (params.jsonTopLevelKey.startsWith('cf:') || params.jsonTopLevelKey.startsWith('cf_'))) {
      return tenantId
    }
    const entityType = typeof params.row.entity_type === 'string' ? params.row.entity_type : null
    if (entityType && params.systemScopedEntityIds.has(entityType)) {
      return `system:${entityType}`
    }
    return tenantId
  }

  if (
    params.qualifiedKey === params.pgvectorKey
    || tableLower === 'custom_field_values'
    || tableLower === 'custom_entities_storage'
  ) {
    return tenantId
  }

  if (params.entityMeta && params.systemScopedEntityIds.has(params.entityMeta.entityId)) {
    return `system:${params.entityMeta.entityId}`
  }

  return tenantId
}

function isWebSearchAdapterPath(path: ReadonlyArray<string>): boolean {
  return path.length === 3 && path[0] === 'adapterOptions'
}

export function isEligibleForUnmappedRotation(params: {
  tableName: string
  columnName: string
  row: Record<string, unknown>
  jsonPath: ReadonlyArray<string>
  hasActiveCustomFieldDef?: boolean
}): boolean {
  const table = params.tableName.toLowerCase()
  const tenantId = typeof params.row.tenant_id === 'string' && params.row.tenant_id.trim()
    ? params.row.tenant_id.trim()
    : null
  if (!tenantId) return false
  if (table === 'custom_field_values') {
    return params.columnName === 'value_text' || params.columnName === 'value_multiline'
  }
  if (table === 'api_keys') {
    return params.columnName === 'session_secret_encrypted'
  }
  if (table === 'module_configs') {
    return (
      params.columnName === 'value_json'
      && params.row.module_id === 'agent_orchestrator'
      && params.row.name === 'web_search'
      && isWebSearchAdapterPath(params.jsonPath)
    )
  }
  if (table === 'custom_entities_storage') {
    return params.hasActiveCustomFieldDef === true
  }
  return false
}

function abortedResult(
  reason: string,
  partial: Partial<KmsReadinessResult> = {},
): KmsReadinessResult {
  return {
    verdict: 'INCOMPLETE',
    exitCode: 1,
    rowsScanned: partial.rowsScanned ?? 0,
    vaultAddr: partial.vaultAddr ?? null,
    mountPath: partial.mountPath ?? null,
    derivedSecretSource: partial.derivedSecretSource ?? null,
    warnings: partial.warnings ?? [],
    tenantStatuses: partial.tenantStatuses ?? {},
    buckets: partial.buckets ?? [],
    incomplete: partial.incomplete ?? [{ store: 'vault', reason }],
    deadData: partial.deadData ?? [],
    remediations: partial.remediations ?? [],
    abortReason: reason,
  }
}

export function formatKmsReadinessReport(result: KmsReadinessResult): string {
  const lines: string[] = []
  if (result.vaultAddr || result.mountPath) {
    lines.push(`Vault target: ${result.vaultAddr ?? '(unset)'}  mountPath: ${result.mountPath ?? '(unset)'}`)
  }
  if (!result.derivedSecretSource) {
    lines.push('Note: no fallback secret is configured; values Vault cannot open are reported as neither.')
  }
  for (const warning of result.warnings) {
    lines.push(warning)
  }
  if (result.abortReason) {
    lines.push(`Summary: ${result.verdict} — ${result.abortReason}`)
    return lines.join('\n')
  }
  for (const [tenantId, status] of Object.entries(result.tenantStatuses).sort(([a], [b]) => a.localeCompare(b))) {
    const label = status === 'invalid_key'
      ? 'Vault key rejected by the driver'
      : status === 'key_deleted'
        ? 'key_deleted (deleted or destroyed in Vault)'
        : 'absent (no Vault key)'
    lines.push(`key ${tenantId}  status=${label}`)
  }
  for (const bucket of result.buckets) {
    const entityPart = bucket.entityId ? `  ${bucket.entityId}` : ''
    const reindexPart = bucket.reindex_needed > 0 ? ` reindex_needed=${bucket.reindex_needed}` : ''
    lines.push(
      `${bucket.tenantKey.startsWith('system:') ? bucket.tenantKey : `tenant ${bucket.tenantKey}`}${entityPart}  ${bucket.store}  vault=${bucket.vault} fallback_only=${bucket.fallback_only} neither=${bucket.neither}${reindexPart}`,
    )
  }
  for (const dead of result.deadData) {
    lines.push(`dead_data  ${dead.store}  count=${dead.count}  ${dead.reason}`)
  }
  for (const inc of result.incomplete) {
    lines.push(`incomplete  ${inc.store}  ${inc.reason}`)
  }
  if (result.remediations.length > 0) {
    lines.push('\nRemediation:')
    const seen = new Set<string>()
    for (const item of result.remediations) {
      let line: string
      switch (item.category) {
        case 'rotate_tenant': {
          const tenantFlag = item.tenantId ? ` --tenant ${item.tenantId}` : ''
          line = `  - ${item.store} (${item.count} fallback_only): run \`yarn mercato entities rotate-encryption-key${tenantFlag}\` with TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret> injected via your secret manager (dry-run first; OSS deployments without rotationProtectionService also pass --acknowledge-unprotected-key-rotation), then re-run this check.`
          break
        }
        case 'rotate_system':
          line = `  - ${item.store} (${item.count} fallback_only): run \`yarn mercato entities rotate-encryption-key --include-system\` (without --tenant or --org) with TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret> injected via your secret manager (dry-run first), then re-run this check.`
          break
        case 'reindex': {
          const tenantFlag = item.tenantId ? ` --tenant ${item.tenantId}` : ''
          line = `  - ${item.store} (${item.count} reindex_needed): run \`yarn mercato query_index reindex${tenantFlag} --force\` and, when vector search is enabled, \`yarn mercato search reindex${tenantFlag} --force\` (wait for vector jobs to finish); delete index rows whose source record is gone.`
          break
        }
        case 'missing_map': {
          const tenantFlag = item.tenantId ? ` --tenant ${item.tenantId}` : ''
          line = `  - ${item.store} (${item.count}): missing active encryption_maps row — restore or seed it (for example \`yarn mercato entities seed-encryption${tenantFlag}\`) before rerunning rotate-encryption-key.`
          break
        }
        case 'key_deleted':
          line = `  - ${item.store} (${item.count}): Vault key is deleted or destroyed — inspect Vault metadata (VAULT_KEY_DELETED / VAULT_KEY_DESTROYED); restore a soft-deleted version with \`vault kv undelete\`, or restore a destroyed key from an approved backup / re-enter or remove the affected rows, then re-run this check.`
          break
        case 'invalid_key':
          line = `  - ${item.store} (${item.count}): Vault key rejected by the driver (fails isDekKey) — replace the key in Vault, then re-run this check.`
          break
        case 'neither':
          line = `  - ${item.store} (${item.count} neither): not repairable by rotation — restore the key that sealed the value or re-enter it.`
          break
        case 'manual_repair':
          line = `  - ${item.store} (${item.count}): manual repair required${item.detail ? ` (${item.detail})` : ''}.`
          break
      }
      if (!seen.has(line)) {
        seen.add(line)
        lines.push(line)
      }
    }
  }
  lines.push(`\nSummary: ${result.verdict}  rows_scanned=${result.rowsScanned}  incomplete=${result.incomplete.length}`)
  return lines.join('\n')
}

export async function runKmsReadinessCheck(options: KmsReadinessRunOptions): Promise<KmsReadinessResult> {
  const env = options.env ?? process.env
  const encryptionEnabled = options.encryptionEnabled ?? isTenantDataEncryptionEnabled
  const now = options.now ?? (() => new Date())
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 500))
  const tenantIdFilter = options.tenantId?.trim() || null
  const pgvectorSchema = options.pgvectorSchema || env.SEARCH_PGVECTOR_SCHEMA?.trim() || DEFAULT_PGVECTOR_SCHEMA
  const pgvectorTable = options.pgvectorTable || env.SEARCH_PGVECTOR_TABLE?.trim() || DEFAULT_PGVECTOR_TABLE
  const pgvectorKey = `${pgvectorSchema.toLowerCase()}.${pgvectorTable.toLowerCase()}`

  if (!encryptionEnabled()) {
    return abortedResult('Tenant data encryption is disabled (TENANT_DATA_ENCRYPTION); nothing can be verified.')
  }

  let vaultSettings: StrictVaultKeyReaderSettings
  try {
    vaultSettings = options.resolveVaultSettings
      ? await options.resolveVaultSettings()
      : await resolveKmsDriverSettings<StrictVaultKeyReaderSettings>(VAULT_DRIVER_ID, { env })
  } catch (error) {
    if (isKmsDriverError(error) && error.code === 'not_registered') {
      return abortedResult(
        `KMS driver "${VAULT_DRIVER_ID}" is not registered in src/providers/kms.ts. Register it in apps/<app>/src/providers/kms.ts, run \`yarn generate\`, and re-run this command.`,
      )
    }
    if (isKmsDriverError(error) && error.code === 'invalid_settings') {
      return abortedResult(
        `Invalid "${VAULT_DRIVER_ID}" settings: ensure VAULT_ADDR and VAULT_TOKEN (or VAULT_TOKEN_FILE) are set correctly.`,
      )
    }
    return abortedResult(`Could not resolve "${VAULT_DRIVER_ID}" settings from src/providers/kms.ts.`)
  }

  if (!vaultSettings.vaultAddr || (!vaultSettings.vaultToken && !vaultSettings.vaultTokenFile)) {
    return abortedResult('VAULT_ADDR and VAULT_TOKEN (or VAULT_TOKEN_FILE) must be set.')
  }

  const mountPath = normalizeMountPath(vaultSettings.mountPath)
  const warnings = buildOperationalWarnings(env, mountPath)
  const derivedSecret = options.resolveDerivedSecret
    ? options.resolveDerivedSecret()
    : resolveDerivedKeySecret()
  const derivedReader = derivedSecret
    ? (options.createDerivedReader
      ? options.createDerivedReader(derivedSecret.secret, { alreadyNormalized: true })
      : createDerivedKeyReader(derivedSecret.secret, { alreadyNormalized: true }))
    : null

  const vaultReader = options.createVaultReader
    ? options.createVaultReader(vaultSettings)
    : createStrictVaultKeyReader(vaultSettings)

  const tenantStatuses: Record<string, KmsReadinessTenantStatus> = {}
  const bucketMap = new Map<string, KmsReadinessBucket>()
  const incomplete: KmsReadinessIncompleteItem[] = []
  const incompleteKeys = new Set<string>()
  const deadDataMap = new Map<string, KmsReadinessDeadDataItem>()
  const remediationMap = new Map<string, KmsReadinessRemediationItem>()
  let rowsScanned = 0

  const addIncomplete = (store: string, reason: string) => {
    const key = `${store}|${reason}`
    if (incompleteKeys.has(key)) return
    incompleteKeys.add(key)
    incomplete.push({ store, reason })
  }

  const addDeadData = (store: string, count: number, reason: string) => {
    const key = `${store}|${reason}`
    const existing = deadDataMap.get(key)
    if (existing) existing.count += count
    else deadDataMap.set(key, { store, count, reason })
  }

  const addRemediation = (item: KmsReadinessRemediationItem) => {
    const key = `${item.category}|${item.store}|${item.tenantId ?? ''}|${item.detail ?? ''}`
    const existing = remediationMap.get(key)
    if (existing) existing.count += item.count
    else remediationMap.set(key, { ...item })
  }

  const recordBucket = (
    keyId: string | null,
    store: string,
    entityId: string | null,
    cls: KmsReadinessClass,
  ) => {
    const tenantKey = keyId ?? '(none)'
    const key = `${tenantKey}|${store}|${entityId ?? ''}`
    let bucket = bucketMap.get(key)
    if (!bucket) {
      bucket = {
        tenantKey,
        store,
        entityId,
        vault: 0,
        fallback_only: 0,
        neither: 0,
        reindex_needed: 0,
      }
      bucketMap.set(key, bucket)
    }
    bucket[cls] += 1
  }

  const activeMapCache = new Map<string, boolean>()
  const hasActiveEncryptionMap = async (
    tenantId: string,
    organizationId: string | null,
    entityId: string,
  ): Promise<boolean> => {
    const cacheKey = `${tenantId}|${organizationId ?? ''}|${entityId}`
    const cached = activeMapCache.get(cacheKey)
    if (cached !== undefined) return cached
    try {
      const rows = organizationId
        ? await options.query(
          `SELECT 1 FROM "public"."encryption_maps" WHERE "tenant_id" = ? AND ("organization_id" = ? OR "organization_id" IS NULL) AND "entity_id" = ? AND "is_active" = true AND "deleted_at" IS NULL LIMIT 1`,
          [tenantId, organizationId, entityId],
        )
        : await options.query(
          `SELECT 1 FROM "public"."encryption_maps" WHERE "tenant_id" = ? AND "organization_id" IS NULL AND "entity_id" = ? AND "is_active" = true AND "deleted_at" IS NULL LIMIT 1`,
          [tenantId, entityId],
        )
      const exists = rows.length > 0
      activeMapCache.set(cacheKey, exists)
      return exists
    } catch {
      activeMapCache.set(cacheKey, false)
      return false
    }
  }

  const activeCustomFieldCache = new Map<string, boolean>()
  const hasActiveCustomFieldDef = async (
    tenantId: string,
    organizationId: string | null,
    entityType: string,
    fieldKey: string,
  ): Promise<boolean> => {
    const cacheKey = `${tenantId}|${organizationId ?? ''}|${entityType}|${fieldKey}`
    const cached = activeCustomFieldCache.get(cacheKey)
    if (cached !== undefined) return cached
    try {
      const rows = organizationId
        ? await options.query(
          `SELECT 1 FROM "public"."custom_field_defs" WHERE "tenant_id" = ? AND ("organization_id" = ? OR "organization_id" IS NULL) AND "entity_id" = ? AND "key" = ? AND "is_active" = true AND "deleted_at" IS NULL LIMIT 1`,
          [tenantId, organizationId, entityType, fieldKey],
        )
        : await options.query(
          `SELECT 1 FROM "public"."custom_field_defs" WHERE "tenant_id" = ? AND "organization_id" IS NULL AND "entity_id" = ? AND "key" = ? AND "is_active" = true AND "deleted_at" IS NULL LIMIT 1`,
          [tenantId, entityType, fieldKey],
        )
      const exists = rows.length > 0
      activeCustomFieldCache.set(cacheKey, exists)
      return exists
    } catch {
      activeCustomFieldCache.set(cacheKey, false)
      return false
    }
  }

  const classifySingle = async (
    keyId: string | null,
    envelope: string,
    derivedCopy: boolean,
    aadContext?: AesGcmAadContext | null,
  ): Promise<{ cls: KmsReadinessClass; plaintext: string | null; keyDeleted?: boolean; invalidKey?: boolean }> => {
    if (!keyId) {
      return { cls: derivedCopy ? 'reindex_needed' : 'neither', plaintext: null }
    }
    const openEnvelope = (dekKey: string): string | null => {
      if (aadContext) {
        const opened = decryptEntityFieldWithAesGcm(envelope, dekKey, aadContext)
        if (opened !== null) return opened
      }
      return decryptWithAesGcm(envelope, dekKey)
    }
    const vaultResult = await vaultReader.readKey(keyId)
    let keyDeleted = false
    if (vaultResult.status === 'ok') {
      if (!isDekKey(vaultResult.key)) {
        tenantStatuses[keyId] = 'invalid_key'
        return { cls: 'neither', plaintext: null, invalidKey: true }
      }
      const plaintext = openEnvelope(vaultResult.key)
      if (plaintext !== null) {
        return { cls: 'vault', plaintext }
      }
    } else if (vaultResult.status === 'absent') {
      tenantStatuses[keyId] = 'absent'
    } else if (vaultResult.status === 'key_deleted') {
      tenantStatuses[keyId] = 'key_deleted'
      keyDeleted = true
    }

    if (derivedReader) {
      const derivedDeks = await resolveReadDeks(derivedReader, keyId)
      const derivedDek = derivedDeks[0] ?? null
      if (derivedDek) {
        const plaintext = openEnvelope(derivedDek.key)
        if (plaintext !== null) {
          return { cls: derivedCopy ? 'reindex_needed' : 'fallback_only', plaintext, keyDeleted }
        }
      }
    }
    return { cls: derivedCopy ? 'reindex_needed' : 'neither', plaintext: null, keyDeleted }
  }

  const walkValue = async (params: {
    value: unknown
    keyId: string | null
    store: string
    entityId: string | null
    field?: string | null
    recordId?: string | null
    altRecordIds?: ReadonlyArray<string>
    derivedCopy: boolean
    deadDataReason?: string
    onClassified?: (cls: KmsReadinessClass, jsonPath: ReadonlyArray<string>, meta: { keyDeleted?: boolean; invalidKey?: boolean }) => Promise<void>
    jsonPath?: ReadonlyArray<string>
    depth?: number
    seen?: WeakSet<object>
  }): Promise<void> => {
    const depth = params.depth ?? 0
    if (params.value == null) return
    if (depth > MAX_JSON_DEPTH) {
      addIncomplete(
        params.store,
        `Nested value exceeded maximum JSON inspection depth (${MAX_JSON_DEPTH})`,
      )
      return
    }
    const path = params.jsonPath ?? []

    if (typeof params.value === 'string') {
      const strValue: string = params.value
      if (isSealedEnvelope(strValue)) {
        if (params.deadDataReason) {
          addDeadData(params.store, 1, params.deadDataReason)
          return
        }
        const aadContext: AesGcmAadContext | null = params.entityId && params.field
          ? {
              tenantId: params.keyId,
              entityId: params.entityId,
              field: params.field,
              recordId: params.recordId ?? null,
            }
          : null
        let outcome = await classifySingle(params.keyId, strValue, params.derivedCopy, aadContext)
        if (
          (outcome.cls === 'neither' || outcome.cls === 'reindex_needed')
          && aadContext
          && (
            params.entityId === 'customers:customer_person_profile'
            || params.entityId === 'customers:customer_company_profile'
          )
        ) {
          const candidateRecordIds = [
            aadContext.recordId ?? null,
            ...(params.altRecordIds ?? []),
          ]
          for (const candidateRecordId of candidateRecordIds) {
            const customerEntityOutcome = await classifySingle(
              params.keyId,
              strValue,
              params.derivedCopy,
              { ...aadContext, entityId: 'customers:customer_entity', recordId: candidateRecordId },
            )
            if (customerEntityOutcome.cls !== 'neither' && customerEntityOutcome.cls !== 'reindex_needed') {
              outcome = customerEntityOutcome
              break
            }
          }
        }
        recordBucket(params.keyId, params.store, params.entityId, outcome.cls)
        if (params.onClassified) {
          await params.onClassified(outcome.cls, path, outcome)
        }
        if (outcome.plaintext !== null) {
          const trimmed: string = outcome.plaintext.trim()
          if (isSealedEnvelope(trimmed)) {
            await walkValue({ ...params, value: trimmed, depth: depth + 1 })
          } else if (
            (trimmed.startsWith('{') && trimmed.endsWith('}'))
            || (trimmed.startsWith('[') && trimmed.endsWith(']'))
          ) {
            let parsed: unknown
            let isJson = false
            try {
              parsed = JSON.parse(trimmed)
              isJson = true
            } catch {
              // Plaintext was not valid JSON; nothing deeper to inspect.
            }
            if (isJson) {
              await walkValue({ ...params, value: parsed, depth: depth + 1 })
            }
          }
        }
        return
      }
      const trimmed = strValue.trim()
      if (
        (trimmed.startsWith('{') && trimmed.endsWith('}'))
        || (trimmed.startsWith('[') && trimmed.endsWith(']'))
      ) {
        let parsed: unknown
        let isJson = false
        try {
          parsed = JSON.parse(trimmed)
          isJson = true
        } catch {
          // Benign text starting/ending with braces/brackets.
        }
        if (isJson) {
          await walkValue({ ...params, value: parsed, depth: depth + 1 })
        }
      }
      return
    }

    if (typeof params.value !== 'object') return
    const seen = params.seen ?? new WeakSet<object>()
    if (seen.has(params.value)) return
    seen.add(params.value)

    if (Array.isArray(params.value)) {
      for (let i = 0; i < params.value.length; i += 1) {
        await walkValue({
          ...params,
          value: params.value[i],
          jsonPath: [...path, String(i)],
          depth: depth + 1,
          seen,
        })
      }
      return
    }

    for (const [k, v] of Object.entries(params.value as Record<string, unknown>)) {
      await walkValue({
        ...params,
        value: v,
        jsonPath: [...path, k],
        depth: depth + 1,
        seen,
      })
    }
  }

  try {
    let preflight: Awaited<ReturnType<StrictVaultKeyReader['preflight']>>
    try {
      preflight = await vaultReader.preflight()
    } catch {
      return abortedResult('unverifiable: Vault preflight check failed unexpectedly.', {
        vaultAddr: vaultSettings.vaultAddr,
        mountPath,
        derivedSecretSource: derivedSecret?.envName ?? null,
        warnings,
      })
    }
    if (!preflight.ok) {
      const missing = preflight.missingCapabilities?.length
        ? ` (missing capabilities: ${preflight.missingCapabilities.join(', ')})`
        : ''
      return abortedResult(
        `unverifiable: Vault preflight failed at ${preflight.check} (${preflight.code})${missing}.`,
        {
          vaultAddr: vaultSettings.vaultAddr,
          mountPath,
          derivedSecretSource: derivedSecret?.envName ?? null,
          warnings,
        },
      )
    }

    const sources = options.sources ?? []
    const { ownedTables, migrationAllowlist, derivedCopyTables } = buildOwnedAndMigrationTables({
      loadedModuleIds: options.loadedModuleIds,
      entityMetadata: options.entityMetadata,
      sources,
      pgvectorSchema,
      pgvectorTable,
    })

    const entityMetaByTable = new Map<string, EntityTableMetadata>()
    for (const meta of options.entityMetadata) {
      entityMetaByTable.set(`${meta.schemaName.toLowerCase()}.${meta.tableName.toLowerCase()}`, meta)
    }

    const tables = await discoverSchemaTables(options.query)
    const currentNow = now()

    for (const table of tables) {
      const qualifiedName = `${table.schemaName}.${table.tableName}`
      const qualifiedKey = qualifiedName.toLowerCase()

      if (migrationAllowlist.has(qualifiedKey)) {
        continue
      }

      if (!ownedTables.has(qualifiedKey)) {
        if (!tenantIdFilter) {
          const probeRows = await options.query(
            `SELECT 1 FROM ${quotePgIdentifier(table.schemaName)}.${quotePgIdentifier(table.tableName)} LIMIT 1`,
          )
          if (probeRows.length > 0) {
            addIncomplete(qualifiedName, 'Non-empty table is not owned by any loaded module')
          }
        }
        continue
      }

      if (table.columns.length === 0) {
        continue
      }

      if (tenantIdFilter && !table.hasTenantId) {
        continue
      }

      if (table.pkColumns.length === 0) {
        addIncomplete(qualifiedName, 'Table has no orderable primary key')
        continue
      }

      const pkCols = table.pkColumns
      const entityMeta = entityMetaByTable.get(qualifiedKey)
      const isDerivedCopy = derivedCopyTables.has(qualifiedKey)
      const isEntityIndexes = qualifiedKey === 'public.entity_indexes'
      const isCustomerSessions = table.tableName.toLowerCase() === 'customer_user_sessions'
      const isApiKeys = table.tableName.toLowerCase() === 'api_keys'
      const isModuleConfigs = table.tableName.toLowerCase() === 'module_configs'
      const isCustomEntitiesStorage = table.tableName.toLowerCase() === 'custom_entities_storage'

      const selectCols = Array.from(
        new Set([
          ...pkCols,
          ...(table.hasTenantId ? ['tenant_id'] : []),
          ...table.metaColumns,
          ...table.columns.map((c) => c.columnName),
        ]),
      )
      const qualifiedTableSql = `${quotePgIdentifier(table.schemaName)}.${quotePgIdentifier(table.tableName)}`
      const pkSqlList = pkCols.map(quotePgIdentifier)
      const orderBySql = pkSqlList.map((colSql) => `${colSql} ASC`).join(', ')
      const cursorLhsSql = pkSqlList.length === 1 ? pkSqlList[0]! : `(${pkSqlList.join(', ')})`
      const cursorRhsSql = pkSqlList.length === 1 ? '?' : `(${pkCols.map(() => '?').join(', ')})`
      const selectSql = selectCols.map(quotePgIdentifier).join(', ')

      options.onProgress?.(`Scanning ${qualifiedName}...`)

      let lastPkValues: unknown[] | null = null
      let tableRowsScanned = 0
      while (true) {
        const whereClauses: string[] = []
        const params: unknown[] = []
        if (tenantIdFilter) {
          whereClauses.push(`${quotePgIdentifier('tenant_id')} = ?`)
          params.push(tenantIdFilter)
        }
        if (lastPkValues !== null) {
          whereClauses.push(`${cursorLhsSql} > ${cursorRhsSql}`)
          params.push(...lastPkValues)
        }
        const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(' AND ')}` : ''
        params.push(batchSize)
        const batch = await options.query(
          `SELECT ${selectSql} FROM ${qualifiedTableSql}${whereSql} ORDER BY ${orderBySql} LIMIT ?`,
          params,
        )
        if (batch.length === 0) break

        for (const row of batch) {
          tableRowsScanned += 1
          rowsScanned += 1
          const rowRecordId = pkCols.length === 1 && row[pkCols[0]!] != null ? String(row[pkCols[0]!]) : null
          const deadSession = (isCustomerSessions || isApiKeys) && isRowExpiredOrDeleted(row, currentNow)
          const deadReason = deadSession
            ? isApiKeys
              ? 'expired or soft-deleted api_key session secret'
              : 'expired or soft-deleted legacy customer_user_sessions row'
            : undefined

          for (const col of table.columns) {
            const rawVal = row[col.columnName]
            if (rawVal == null) continue
            const store = `${qualifiedName}.${col.columnName}`
            const isBpchar = col.udtName === 'bpchar'
            const isArrayCol = col.udtName === '_text' || col.udtName === '_varchar' || col.udtName === '_bpchar'

            if (isArrayCol) {
              const items = parsePgTextArray(rawVal)
              for (const item of items) {
                const candidate = col.udtName === '_bpchar' ? item.trimEnd() : item
                const keyId = resolveRowKeyId({
                  table,
                  qualifiedKey,
                  row,
                  entityMeta,
                  systemScopedEntityIds: options.systemScopedEntityIds,
                  pgvectorKey,
                })
                await walkValue({
                  value: candidate,
                  keyId,
                  store,
                  entityId: entityMeta?.entityId ?? null,
                  field: col.columnName,
                  recordId: rowRecordId,
                  derivedCopy: isDerivedCopy,
                  deadDataReason: deadReason,
                  onClassified: async (cls, jsonPath, meta) => {
                    await recordRemediationForHit({
                      cls,
                      meta,
                      store,
                      tableName: table.tableName,
                      columnName: col.columnName,
                      row,
                      keyId,
                      entityMeta,
                      jsonPath,
                      isDerivedCopy,
                      isModuleConfigs,
                      isCustomEntitiesStorage,
                      addRemediation,
                      hasActiveEncryptionMap,
                      hasActiveCustomFieldDef,
                    })
                  },
                })
              }
              continue
            }

            if (isEntityIndexes && col.columnName === 'doc') {
              let docObj: unknown = rawVal
              if (typeof rawVal === 'string') {
                const trimmed = rawVal.trim()
                if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                  try {
                    docObj = JSON.parse(trimmed)
                  } catch {
                    docObj = rawVal
                  }
                }
              }
              if (docObj && typeof docObj === 'object' && !Array.isArray(docObj)) {
                const docRecord = docObj as Record<string, unknown>
                const primaryRecordId = row.entity_id != null ? String(row.entity_id) : rowRecordId
                const altRecordIds = [
                  docRecord.entity_id != null ? String(docRecord.entity_id) : null,
                  docRecord.id != null ? String(docRecord.id) : null,
                ].filter((id): id is string => Boolean(id && id !== primaryRecordId))
                for (const [docKey, docVal] of Object.entries(docRecord)) {
                  const keyId = resolveRowKeyId({
                    table,
                    qualifiedKey,
                    row,
                    entityMeta,
                    systemScopedEntityIds: options.systemScopedEntityIds,
                    pgvectorKey,
                    jsonTopLevelKey: docKey,
                  })
                  await walkValue({
                    value: docVal,
                    keyId,
                    store,
                    entityId: typeof row.entity_type === 'string' ? row.entity_type : entityMeta?.entityId ?? null,
                    field: docKey,
                    recordId: primaryRecordId,
                    altRecordIds,
                    derivedCopy: true,
                    jsonPath: [docKey],
                    onClassified: async (cls, _jsonPath, meta) => {
                      if (meta.keyDeleted) addRemediation({ category: 'key_deleted', store, count: 1, tenantId: keyId })
                      else if (meta.invalidKey) addRemediation({ category: 'invalid_key', store, count: 1, tenantId: keyId })
                      else if (cls === 'reindex_needed') {
                        addRemediation({ category: 'reindex', store, count: 1, tenantId: keyId })
                      }
                    },
                  })
                }
                continue
              }
            }

            const value = isBpchar && typeof rawVal === 'string' ? rawVal.trimEnd() : rawVal
            const keyId = resolveRowKeyId({
              table,
              qualifiedKey,
              row,
              entityMeta,
              systemScopedEntityIds: options.systemScopedEntityIds,
              pgvectorKey,
            })
            await walkValue({
              value,
              keyId,
              store,
              entityId: entityMeta?.entityId ?? null,
              field: col.columnName,
              recordId: rowRecordId,
              derivedCopy: isDerivedCopy,
              deadDataReason: deadReason,
              onClassified: async (cls, jsonPath, meta) => {
                await recordRemediationForHit({
                  cls,
                  meta,
                  store,
                  tableName: table.tableName,
                  columnName: col.columnName,
                  row,
                  keyId,
                  entityMeta,
                  jsonPath,
                  isDerivedCopy,
                  isModuleConfigs,
                  isCustomEntitiesStorage,
                  addRemediation,
                  hasActiveEncryptionMap,
                  hasActiveCustomFieldDef,
                })
              },
            })
          }
        }

        const lastRow = batch[batch.length - 1]!
        lastPkValues = pkCols.map((col) => lastRow[col])
        if (batch.length < batchSize) break
      }

      if (tableRowsScanned > 0) {
        options.onProgress?.(`  ${qualifiedName}: ${tableRowsScanned} row(s)`)
      }
    }

    const sourceCtx: KmsReadinessSourceContext = {
      query: options.query,
      vaultReader,
      derivedReader,
      tenantId: tenantIdFilter,
      batchSize,
      classifyValue: async (keyId, value, opts) => {
        if (typeof value !== 'string' || !isSealedEnvelope(value)) return null
        const outcome = await classifySingle(keyId, value, opts?.derivedCopy === true)
        return outcome.cls
      },
    }

    for (const source of sources) {
      try {
        for await (const event of source.scan(sourceCtx) as AsyncIterable<KmsReadinessScanEvent>) {
          if (event.kind === 'incomplete') {
            addIncomplete(event.store, event.reason)
          } else if (event.kind === 'dead_data') {
            addDeadData(event.store, event.count, event.reason)
          } else if (event.kind === 'value') {
            recordBucket(event.keyId, event.store, null, event.class)
            if (event.class === 'fallback_only') {
              addRemediation({
                category: 'manual_repair',
                store: event.store,
                count: 1,
                tenantId: event.keyId,
                detail: event.detail ?? 'external source object',
              })
            } else if (event.class === 'neither') {
              addRemediation({ category: 'neither', store: event.store, count: 1, tenantId: event.keyId })
            } else if (event.class === 'reindex_needed') {
              addRemediation({ category: 'reindex', store: event.store, count: 1, tenantId: event.keyId })
            }
          }
        }
      } catch (error) {
        if (isStrictVaultKeyError(error)) throw error
        addIncomplete(
          source.id,
          `Readiness source failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    const buckets = Array.from(bucketMap.values())
    const hasBlockingValue = buckets.some(
      (b) => b.fallback_only > 0 || b.neither > 0 || b.reindex_needed > 0,
    )
    const hasInvalidKey = Object.values(tenantStatuses).some((s) => s === 'invalid_key')
    const hasIncomplete = incomplete.length > 0

    let verdict: KmsReadinessVerdict
    if (hasIncomplete) {
      verdict = 'INCOMPLETE'
    } else if (tenantIdFilter) {
      verdict = 'PARTIAL'
    } else if (hasBlockingValue || hasInvalidKey) {
      verdict = 'NOT READY'
    } else {
      verdict = 'READY'
    }

    return {
      verdict,
      exitCode: verdict === 'READY' ? 0 : 1,
      rowsScanned,
      vaultAddr: vaultSettings.vaultAddr,
      mountPath,
      derivedSecretSource: derivedSecret?.envName ?? null,
      warnings,
      tenantStatuses,
      buckets,
      incomplete,
      deadData: Array.from(deadDataMap.values()),
      remediations: Array.from(remediationMap.values()),
    }
  } catch (error) {
    if (isStrictVaultKeyError(error)) {
      const reason = error.code === 'bad_route'
        ? 'unverifiable: the configured mount does not exist'
        : error.code === 'denied'
          ? 'unverifiable: Vault denied access to tenant key'
          : `unverifiable: ${error.code}`
      return abortedResult(reason, {
        vaultAddr: vaultSettings.vaultAddr,
        mountPath,
        derivedSecretSource: derivedSecret?.envName ?? null,
        warnings,
        rowsScanned,
        tenantStatuses,
      })
    }
    if (error instanceof StrictVaultKeyError) {
      return abortedResult(`unverifiable: ${error.code}`, {
        vaultAddr: vaultSettings.vaultAddr,
        mountPath,
        derivedSecretSource: derivedSecret?.envName ?? null,
        warnings,
        rowsScanned,
        tenantStatuses,
      })
    }
    throw error
  } finally {
    vaultReader.close()
  }
}

async function recordRemediationForHit(params: {
  cls: KmsReadinessClass
  meta: { keyDeleted?: boolean; invalidKey?: boolean }
  store: string
  tableName: string
  columnName: string
  row: Record<string, unknown>
  keyId: string | null
  entityMeta: EntityTableMetadata | undefined
  jsonPath: ReadonlyArray<string>
  isDerivedCopy: boolean
  isModuleConfigs: boolean
  isCustomEntitiesStorage: boolean
  addRemediation: (item: KmsReadinessRemediationItem) => void
  hasActiveEncryptionMap: (tenantId: string, organizationId: string | null, entityId: string) => Promise<boolean>
  hasActiveCustomFieldDef: (tenantId: string, organizationId: string | null, entityType: string, fieldKey: string) => Promise<boolean>
}): Promise<void> {
  if (params.cls === 'vault') return
  if (params.meta.invalidKey) {
    params.addRemediation({ category: 'invalid_key', store: params.store, count: 1, tenantId: params.keyId })
    return
  }
  if (params.meta.keyDeleted) {
    params.addRemediation({ category: 'key_deleted', store: params.store, count: 1, tenantId: params.keyId })
    return
  }
  if (params.cls === 'reindex_needed') {
    params.addRemediation({ category: 'reindex', store: params.store, count: 1, tenantId: params.keyId })
    return
  }
  if (params.cls === 'neither') {
    if (params.tableName.toLowerCase() === 'customer_user_sessions') {
      params.addRemediation({
        category: 'manual_repair',
        store: params.store,
        count: 1,
        detail: 'active legacy customer_user_sessions row',
      })
      return
    }
    if (!params.keyId) {
      params.addRemediation({
        category: 'manual_repair',
        store: params.store,
        count: 1,
        detail: 'unresolvable key id',
      })
      return
    }
    params.addRemediation({ category: 'neither', store: params.store, count: 1, tenantId: params.keyId })
    return
  }

  // fallback_only
  if (params.keyId?.startsWith('system:')) {
    params.addRemediation({ category: 'rotate_system', store: params.store, count: 1, tenantId: params.keyId })
    return
  }

  const tenantId = typeof params.row.tenant_id === 'string' && params.row.tenant_id.trim()
    ? params.row.tenant_id.trim()
    : null
  const organizationId = typeof params.row.organization_id === 'string' && params.row.organization_id.trim()
    ? params.row.organization_id.trim()
    : null

  if (params.entityMeta && params.entityMeta.encryptedColumns.has(params.columnName)) {
    if (tenantId) {
      const hasMap = await params.hasActiveEncryptionMap(tenantId, organizationId, params.entityMeta.entityId)
      if (!hasMap) {
        params.addRemediation({ category: 'missing_map', store: params.store, count: 1, tenantId })
        return
      }
      params.addRemediation({ category: 'rotate_tenant', store: params.store, count: 1, tenantId })
      return
    }
  }

  if (params.tableName.toLowerCase() === 'integration_credentials' && params.columnName === 'credentials' && tenantId) {
    const hasMap = await params.hasActiveEncryptionMap(tenantId, organizationId, 'integrations:integration_credentials')
    if (!hasMap) {
      params.addRemediation({ category: 'missing_map', store: params.store, count: 1, tenantId })
      return
    }
    params.addRemediation({ category: 'rotate_tenant', store: params.store, count: 1, tenantId })
    return
  }

  let hasActiveDef = false
  if (params.isCustomEntitiesStorage && tenantId && params.jsonPath.length >= 1) {
    const entityType = typeof params.row.entity_type === 'string' ? params.row.entity_type : null
    if (entityType) {
      hasActiveDef = await params.hasActiveCustomFieldDef(tenantId, organizationId, entityType, params.jsonPath[0]!)
    }
  }

  if (
    isEligibleForUnmappedRotation({
      tableName: params.tableName,
      columnName: params.columnName,
      row: params.row,
      jsonPath: params.jsonPath,
      hasActiveCustomFieldDef: hasActiveDef,
    })
  ) {
    params.addRemediation({ category: 'rotate_tenant', store: params.store, count: 1, tenantId })
    return
  }

  const detail = params.isModuleConfigs
    ? 'module_configs row outside agent_orchestrator web_search adapterOptions'
    : params.isCustomEntitiesStorage
      ? 'custom_entities_storage row with null tenant_id or inactive/deleted custom_field_defs'
      : 'unmapped store outside rotate-encryption-key scope'
  params.addRemediation({ category: 'manual_repair', store: params.store, count: 1, tenantId, detail })
}
