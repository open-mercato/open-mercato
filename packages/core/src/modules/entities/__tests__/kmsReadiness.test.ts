import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import {
  StrictVaultKeyError,
  createDerivedKeyReader,
  type StrictVaultKeyReadResult,
  type StrictVaultKeyReader,
} from '@open-mercato/shared/lib/encryption/kmsReadiness'
import { KmsDriverError } from '@open-mercato/shared/lib/encryption/kms-driver'
import { registerDatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import {
  discoverKmsReadinessSourcesFromContainer,
  formatKmsReadinessReport,
  isEligibleForUnmappedRotation,
  isSealedEnvelope,
  runKmsReadinessCheck,
  type EntityTableMetadata,
} from '../lib/kmsReadiness'
import { rotateUnmappedStores } from '../lib/rotate-unmapped-stores'

type FakeTableDef = {
  schemaName: string
  tableName: string
  pkColumns: string[]
  hasTenantId: boolean
  metaColumns?: string[]
  columns: Array<{ columnName: string; udtName: string }>
  rows: Array<Record<string, unknown>>
}

function createFakeQuery(
  tables: FakeTableDef[],
  opts: {
    encryptionMaps?: Array<{ tenant_id: string; organization_id?: string | null; entity_id: string; is_active: boolean; deleted_at: string | null }>
    customFieldDefs?: Array<{ tenant_id: string; organization_id?: string | null; entity_id: string; key: string; is_active?: boolean; deleted_at: string | null }>
    artifactProbeHits?: Record<string, boolean>
  } = {},
) {
  return async (sql: string, params: readonly unknown[] = []): Promise<ReadonlyArray<Record<string, unknown>>> => {
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('FROM pg_catalog.pg_class c') && normalized.includes('pk_columns')) {
      return tables.map((t) => ({
        schema_name: t.schemaName,
        table_name: t.tableName,
        pk_columns: t.pkColumns,
        has_tenant_id: t.hasTenantId,
        meta_columns: t.metaColumns ?? [],
      }))
    }
    if (normalized.includes('FROM pg_catalog.pg_class c') && normalized.includes('a.attname AS column_name')) {
      return tables.flatMap((t) => t.columns.map((c) => ({
        schema_name: t.schemaName,
        table_name: t.tableName,
        column_name: c.columnName,
        udt_name: c.udtName,
      })))
    }
    if (normalized.includes('FROM "public"."encryption_maps"')) {
      const hasOrgFilter = normalized.includes('"organization_id" = ?')
      const tenantId = params[0]
      const orgId = hasOrgFilter ? params[1] : null
      const entityId = hasOrgFilter ? params[2] : params[1]
      return (opts.encryptionMaps ?? []).some(
        (m) => m.tenant_id === tenantId
          && m.entity_id === entityId
          && m.is_active
          && m.deleted_at === null
          && (orgId === null ? (m.organization_id ?? null) === null : ((m.organization_id ?? null) === orgId || (m.organization_id ?? null) === null)),
      )
        ? [{ '?column?': 1 }]
        : []
    }
    if (normalized.includes('FROM "public"."custom_field_defs"')) {
      const hasOrgFilter = normalized.includes('"organization_id" = ?')
      const tenantId = params[0]
      const orgId = hasOrgFilter ? params[1] : null
      const entityId = hasOrgFilter ? params[2] : params[1]
      const key = hasOrgFilter ? params[3] : params[2]
      return (opts.customFieldDefs ?? []).some(
        (d) => d.tenant_id === tenantId
          && d.entity_id === entityId
          && d.key === key
          && d.is_active !== false
          && d.deleted_at === null
          && (orgId === null ? (d.organization_id ?? null) === null : ((d.organization_id ?? null) === orgId || (d.organization_id ?? null) === null)),
      )
        ? [{ '?column?': 1 }]
        : []
    }
    if (opts.artifactProbeHits) {
      for (const [needle, hit] of Object.entries(opts.artifactProbeHits)) {
        if (normalized.includes(needle)) return hit ? [{ '?column?': 1 }] : []
      }
    }
    const probeMatch = /^SELECT 1 FROM "([^"]+)"\."([^"]+)" LIMIT 1$/i.exec(normalized)
    if (probeMatch) {
      const tbl = tables.find((t) => t.schemaName === probeMatch[1] && t.tableName === probeMatch[2])
      return tbl && tbl.rows.length > 0 ? [{ '?column?': 1 }] : []
    }
    const selectMatch = /FROM "([^"]+)"\."([^"]+)"(.*?)ORDER BY (.+?) LIMIT \?$/i.exec(normalized)
    if (selectMatch) {
      const [, schemaName, tableName, whereClause, orderByClause] = selectMatch
      const tbl = tables.find((t) => t.schemaName === schemaName && t.tableName === tableName)
      if (!tbl) return []
      const pkCols = Array.from(orderByClause.matchAll(/"([^"]+)" ASC/g), (m) => m[1]!)
      const compareTuple = (left: string[], right: string[]): number => {
        for (let i = 0; i < left.length; i += 1) {
          if (left[i]! < right[i]!) return -1
          if (left[i]! > right[i]!) return 1
        }
        return 0
      }
      let rows = [...tbl.rows].sort((a, b) => compareTuple(
        pkCols.map((c) => String(a[c])),
        pkCols.map((c) => String(b[c])),
      ))
      let pIdx = 0
      if (whereClause.includes('"tenant_id" = ?')) {
        const tenantFilter = params[pIdx++]
        rows = rows.filter((r) => r.tenant_id === tenantFilter)
      }
      if (whereClause.includes(' > ')) {
        const cursor = pkCols.map(() => String(params[pIdx++]))
        rows = rows.filter((r) => compareTuple(pkCols.map((c) => String(r[c])), cursor) > 0)
      }
      const limit = Number(params[pIdx] ?? 500)
      return rows.slice(0, limit)
    }
    return []
  }
}

function makeFakeVaultReader(
  keys: Record<string, StrictVaultKeyReadResult | Error>,
  preflightResult: Awaited<ReturnType<StrictVaultKeyReader['preflight']>> = { ok: true },
): StrictVaultKeyReader {
  return {
    preflight: async () => preflightResult,
    readKey: async (tenantId) => {
      const entry = keys[tenantId]
      if (entry instanceof Error) throw entry
      return entry ?? { status: 'absent' }
    },
    close: () => undefined,
  }
}

describe('entities check-kms-readiness', () => {
  const TENANT_A = '11111111-1111-4111-8111-111111111111'
  const TENANT_B = '22222222-2222-4222-8222-222222222222'
  const SYSTEM_ENTITY = 'onboarding:onboarding_request'
  const FALLBACK_SECRET = 'fallback-secret-for-kms-readiness'

  it('rejects benign colon-delimited text ending in :v1', () => {
    expect(isSealedEnvelope('aaaa:bbbb:cccc:v1')).toBe(false)
    expect(isSealedEnvelope('not-base64!!!!!!:bbbb:not-base64!!!!!!!!!!!!!!:v1')).toBe(false)
    const dek = generateDek()
    expect(isSealedEnvelope(encryptWithAesGcm('hello', dek).raw)).toBe(true)
  })

  it('reports READY (exit 0) when all owned tables and derived copies open with valid Vault keys', async () => {
    registerDatabaseModuleDeclarations([
      {
        moduleId: 'feature_toggles',
        declarations: {
          storageTables: [{
            schema: 'public',
            table: 'feature_toggle_audit_logs',
            tenantColumn: null,
            tenantType: null,
            tenantNullable: true,
            classification: 'deferred',
            reason: 'test',
          }],
        },
      },
    ])
    const vaultKeyA = generateDek()
    const tables: FakeTableDef[] = [
      {
        schemaName: 'public',
        tableName: 'customer_people',
        pkColumns: ['id'],
        hasTenantId: true,
        columns: [
          { columnName: 'first_name', udtName: 'varchar' },
          { columnName: 'tag_code', udtName: 'bpchar' },
          { columnName: 'notes_arr', udtName: '_text' },
        ],
        rows: [
          {
            id: 'r1',
            tenant_id: TENANT_A,
            first_name: encryptWithAesGcm('Alice', vaultKeyA).raw,
            tag_code: `${encryptWithAesGcm('VIP', vaultKeyA).raw}    `,
            notes_arr: [encryptWithAesGcm('note1', vaultKeyA).raw, 'plain-note'],
          },
        ],
      },
      {
        schemaName: 'public',
        tableName: 'feature_toggle_audit_logs',
        pkColumns: ['id'],
        hasTenantId: false,
        columns: [{ columnName: 'action', udtName: 'text' }],
        rows: [{ id: 'f1', action: 'updated' }],
      },
      {
        schemaName: 'public',
        tableName: 'mikro_orm_migrations_customers',
        pkColumns: ['id'],
        hasTenantId: false,
        columns: [{ columnName: 'name', udtName: 'text' }],
        rows: [{ id: 'm1', name: 'Migration1' }],
      },
    ]
    const entityMetadata: EntityTableMetadata[] = [
      {
        schemaName: 'public',
        tableName: 'customer_people',
        entityId: 'customers:customer_person_profile',
        encryptedColumns: new Set(['first_name', 'tag_code', 'notes_arr']),
      },
    ]

    const result = await runKmsReadinessCheck({
      query: createFakeQuery(tables),
      loadedModuleIds: ['customers', 'feature_toggles'],
      entityMetadata,
      systemScopedEntityIds: new Set([SYSTEM_ENTITY]),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: vaultKeyA } }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
      env: { VAULT_KV_PATH: 'secret/data', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: FALLBACK_SECRET },
    })

    expect(result.verdict).toBe('READY')
    expect(result.exitCode).toBe(0)
    expect(result.buckets.reduce((sum, b) => sum + b.vault, 0)).toBe(3)
    expect(result.buckets.every((b) => b.fallback_only === 0 && b.neither === 0 && b.reindex_needed === 0)).toBe(true)
    expect(result.warnings.some((w) => w.includes('LOOKUP_HASH_PEPPER'))).toBe(true)
    expect(result.warnings.some((w) => w.includes('queue jobs'))).toBe(true)
  })

  it('detects fallback_only in nested integration_credentials inner blob even when outer envelope is Vault-sealed', async () => {
    const vaultKeyA = generateDek()
    const derivedReader = createDerivedKeyReader(FALLBACK_SECRET, { alreadyNormalized: true })
    const derivedKeyA = (await derivedReader.getTenantDek(TENANT_A))!.key
    const innerFallback = encryptWithAesGcm('{"apiKey":"sk-test"}', derivedKeyA).raw
    const outerVault = encryptWithAesGcm(
      JSON.stringify({ __om_encrypted_credentials_blob_v1: innerFallback }),
      vaultKeyA,
    ).raw

    const tables: FakeTableDef[] = [
      {
        schemaName: 'public',
        tableName: 'integration_credentials',
        pkColumns: ['id'],
        hasTenantId: true,
        columns: [{ columnName: 'credentials', udtName: 'jsonb' }],
        rows: [{ id: 'c1', tenant_id: TENANT_A, credentials: outerVault }],
      },
    ]

    const result = await runKmsReadinessCheck({
      query: createFakeQuery(tables, {
        encryptionMaps: [{
          tenant_id: TENANT_A,
          entity_id: 'integrations:integration_credentials',
          is_active: true,
          deleted_at: null,
        }],
      }),
      loadedModuleIds: ['integrations'],
      entityMetadata: [{
        schemaName: 'public',
        tableName: 'integration_credentials',
        entityId: 'integrations:integration_credentials',
        encryptedColumns: new Set(['credentials']),
      }],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: vaultKeyA } }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
      env: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: FALLBACK_SECRET },
    })

    expect(result.verdict).toBe('NOT READY')
    expect(result.exitCode).toBe(1)
    expect(result.buckets[0]).toMatchObject({ vault: 1, fallback_only: 1 })
    expect(result.remediations.some((r) => r.category === 'rotate_tenant')).toBe(true)

    const missingMapResult = await runKmsReadinessCheck({
      query: createFakeQuery(tables),
      loadedModuleIds: ['integrations'],
      entityMetadata: [{
        schemaName: 'public',
        tableName: 'integration_credentials',
        entityId: 'integrations:integration_credentials',
        encryptedColumns: new Set(['credentials']),
      }],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: vaultKeyA } }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
      env: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: FALLBACK_SECRET },
    })
    expect(missingMapResult.remediations.some((r) => r.category === 'missing_map')).toBe(true)
  })

  it('uses exact shared-store key ids for entity_indexes (cf:* vs base), non-public pgvector, custom_field_values, and custom_entities_storage', async () => {
    const vaultKeyA = generateDek()
    const systemKey = generateDek()
    const derivedReader = createDerivedKeyReader(FALLBACK_SECRET, { alreadyNormalized: true })
    const derivedKeyA = (await derivedReader.getTenantDek(TENANT_A))!.key

    const tables: FakeTableDef[] = [
      {
        schemaName: 'public',
        tableName: 'entity_indexes',
        pkColumns: ['id'],
        hasTenantId: true,
        metaColumns: ['entity_type'],
        columns: [{ columnName: 'doc', udtName: 'jsonb' }],
        rows: [{
          id: 'idx1',
          tenant_id: TENANT_A,
          entity_type: SYSTEM_ENTITY,
          doc: {
            email: encryptWithAesGcm('sys@example.com', systemKey).raw,
            'cf:note': encryptWithAesGcm('cf-val', derivedKeyA).raw,
          },
        }],
      },
      {
        schemaName: 'vectors',
        tableName: 'vector_search',
        pkColumns: ['id'],
        hasTenantId: true,
        metaColumns: ['entity_id'],
        columns: [{ columnName: 'result_title', udtName: 'text' }],
        rows: [{
          id: 'v1',
          tenant_id: TENANT_A,
          entity_id: SYSTEM_ENTITY,
          result_title: encryptWithAesGcm('vec-title', derivedKeyA).raw,
        }],
      },
      {
        schemaName: 'public',
        tableName: 'custom_field_values',
        pkColumns: ['id'],
        hasTenantId: true,
        metaColumns: ['entity_id'],
        columns: [{ columnName: 'value_text', udtName: 'text' }],
        rows: [{
          id: 'cf1',
          tenant_id: TENANT_A,
          entity_id: SYSTEM_ENTITY,
          value_text: encryptWithAesGcm('tenant-key-sealed', vaultKeyA).raw,
        }],
      },
      {
        schemaName: 'public',
        tableName: 'custom_entities_storage',
        pkColumns: ['id'],
        hasTenantId: true,
        metaColumns: ['entity_type'],
        columns: [{ columnName: 'doc', udtName: 'jsonb' }],
        rows: [{
          id: 'ce1',
          tenant_id: TENANT_A,
          entity_type: SYSTEM_ENTITY,
          doc: { secret: encryptWithAesGcm('tenant-key-ce', vaultKeyA).raw },
        }],
      },
    ]

    registerDatabaseModuleDeclarations([
      {
        moduleId: 'search',
        declarations: {
          storageTables: [{
            schema: 'vectors',
            table: 'vector_search',
            tenantColumn: 'tenant_id',
            tenantType: 'uuid',
            tenantNullable: false,
            classification: 'deferred',
            reason: 'test',
          }],
        },
      },
    ])

    const result = await runKmsReadinessCheck({
      query: createFakeQuery(tables),
      loadedModuleIds: ['search', 'entities'],
      entityMetadata: [
        { schemaName: 'public', tableName: 'entity_indexes', entityId: 'query_index:entity_index', encryptedColumns: new Set() },
        { schemaName: 'public', tableName: 'custom_field_values', entityId: 'entities:custom_field_value', encryptedColumns: new Set() },
        { schemaName: 'public', tableName: 'custom_entities_storage', entityId: 'entities:custom_entity_storage', encryptedColumns: new Set() },
      ],
      systemScopedEntityIds: new Set([SYSTEM_ENTITY]),
      pgvectorSchema: 'vectors',
      pgvectorTable: 'vector_search',
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({
        [TENANT_A]: { status: 'ok', key: vaultKeyA },
        [`system:${SYSTEM_ENTITY}`]: { status: 'ok', key: systemKey },
      }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
    })

    expect(result.verdict).toBe('NOT READY')
    expect(result.buckets.find((b) => b.tenantKey === `system:${SYSTEM_ENTITY}` && b.store === 'public.entity_indexes.doc')?.vault).toBe(1)
    expect(result.buckets.find((b) => b.tenantKey === TENANT_A && b.store === 'public.entity_indexes.doc')?.reindex_needed).toBe(1)
    expect(result.buckets.find((b) => b.tenantKey === TENANT_A && b.store === 'vectors.vector_search.result_title')?.reindex_needed).toBe(1)
    expect(result.buckets.find((b) => b.tenantKey === TENANT_A && b.store === 'public.custom_field_values.value_text')?.vault).toBe(1)
    expect(result.buckets.find((b) => b.tenantKey === TENANT_A && b.store === 'public.custom_entities_storage.doc')?.vault).toBe(1)
  })

  it('handles invalid_key, key_deleted per-tenant (blocking vs clean), unowned tables, missing PK, and --tenant PARTIAL', async () => {
    const validKey = generateDek()
    const tables: FakeTableDef[] = [
      {
        schemaName: 'public',
        tableName: 'customer_people',
        pkColumns: ['id'],
        hasTenantId: true,
        columns: [{ columnName: 'first_name', udtName: 'text' }],
        rows: [
          { id: '1', tenant_id: TENANT_A, first_name: encryptWithAesGcm('a', validKey).raw },
          { id: '2', tenant_id: TENANT_B, first_name: encryptWithAesGcm('b', validKey).raw },
        ],
      },
      {
        schemaName: 'public',
        tableName: 'disabled_module_table',
        pkColumns: ['id'],
        hasTenantId: false,
        columns: [{ columnName: 'secret', udtName: 'text' }],
        rows: [{ id: 'x', secret: 'val' }],
      },
      {
        schemaName: 'public',
        tableName: 'no_pk_table',
        pkColumns: [],
        hasTenantId: false,
        columns: [{ columnName: 'val', udtName: 'text' }],
        rows: [],
      },
    ]

    const baseOpts = {
      query: createFakeQuery(tables),
      loadedModuleIds: ['customers'],
      entityMetadata: [
        { schemaName: 'public', tableName: 'customer_people', entityId: 'customers:customer_person_profile', encryptedColumns: new Set(['first_name']) },
        { schemaName: 'public', tableName: 'no_pk_table', entityId: 'customers:no_pk', encryptedColumns: new Set() },
      ],
      systemScopedEntityIds: new Set<string>(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    }

    const fullRun = await runKmsReadinessCheck({
      ...baseOpts,
      createVaultReader: () => makeFakeVaultReader({
        [TENANT_A]: { status: 'ok', key: 'not-a-valid-32-byte-dek' },
        [TENANT_B]: { status: 'key_deleted' },
      }),
    })
    expect(fullRun.verdict).toBe('INCOMPLETE')
    expect(fullRun.exitCode).toBe(1)
    expect(fullRun.tenantStatuses[TENANT_A]).toBe('invalid_key')
    expect(fullRun.tenantStatuses[TENANT_B]).toBe('key_deleted')
    expect(fullRun.incomplete.map((i) => i.store).sort()).toEqual(['public.disabled_module_table', 'public.no_pk_table'])

    // --tenant skips deployment-wide unowned-table probing and tenant-less tables with no single-column PK, still PARTIAL and exits 1.
    const tenantRun = await runKmsReadinessCheck({
      ...baseOpts,
      tenantId: TENANT_A,
      createVaultReader: () => makeFakeVaultReader({
        [TENANT_A]: { status: 'ok', key: validKey },
      }),
    })
    expect(tenantRun.verdict).toBe('PARTIAL')
    expect(tenantRun.exitCode).toBe(1)
    expect(tenantRun.incomplete).toEqual([])

    // key_deleted tenant with zero sealed rows does NOT block READY.
    const cleanDeleted = await runKmsReadinessCheck({
      query: createFakeQuery([
        {
          schemaName: 'public',
          tableName: 'customer_people',
          pkColumns: ['id'],
          hasTenantId: true,
          columns: [{ columnName: 'first_name', udtName: 'text' }],
          rows: [{ id: '1', tenant_id: TENANT_A, first_name: encryptWithAesGcm('ok', validKey).raw }],
        },
      ]),
      loadedModuleIds: ['customers'],
      entityMetadata: [
        { schemaName: 'public', tableName: 'customer_people', entityId: 'customers:customer_person_profile', encryptedColumns: new Set(['first_name']) },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({
        [TENANT_A]: { status: 'ok', key: validKey },
        [TENANT_B]: { status: 'key_deleted' },
      }),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    })
    expect(cleanDeleted.verdict).toBe('READY')
    expect(cleanDeleted.exitCode).toBe(0)
  })

  it('classifies expired/soft-deleted api_keys and customer_user_sessions as dead_data and active legacy sessions as blocking neither', async () => {
    const validKey = generateDek()
    const now = new Date('2026-12-21T12:00:00Z')
    const tables: FakeTableDef[] = [
      {
        schemaName: 'public',
        tableName: 'api_keys',
        pkColumns: ['id'],
        hasTenantId: true,
        metaColumns: ['expires_at', 'deleted_at'],
        columns: [{ columnName: 'session_secret_encrypted', udtName: 'text' }],
        rows: [{
          id: 'k1',
          tenant_id: TENANT_A,
          expires_at: '2026-01-01T00:00:00Z',
          deleted_at: null,
          session_secret_encrypted: encryptWithAesGcm('dead-secret', validKey).raw,
        }],
      },
      {
        schemaName: 'public',
        tableName: 'customer_user_sessions',
        pkColumns: ['id'],
        hasTenantId: false,
        metaColumns: ['expires_at', 'deleted_at'],
        columns: [{ columnName: 'ip_address', udtName: 'text' }],
        rows: [
          {
            id: 's-expired',
            expires_at: '2026-01-01T00:00:00Z',
            deleted_at: null,
            ip_address: encryptWithAesGcm('1.2.3.4', validKey).raw,
          },
          {
            id: 's-deleted',
            expires_at: '2027-01-01T00:00:00Z',
            deleted_at: '2026-06-01T00:00:00Z',
            ip_address: encryptWithAesGcm('5.6.7.8', validKey).raw,
          },
          {
            id: 's-active',
            expires_at: '2027-01-01T00:00:00Z',
            deleted_at: null,
            ip_address: encryptWithAesGcm('9.9.9.9', validKey).raw,
          },
        ],
      },
    ]

    const result = await runKmsReadinessCheck({
      query: createFakeQuery(tables),
      loadedModuleIds: ['api_keys', 'customer_accounts'],
      entityMetadata: [
        { schemaName: 'public', tableName: 'api_keys', entityId: 'api_keys:api_key', encryptedColumns: new Set() },
        { schemaName: 'public', tableName: 'customer_user_sessions', entityId: 'customer_accounts:customer_user_session', encryptedColumns: new Set() },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: validKey } }),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
      now: () => now,
    })

    expect(result.deadData).toHaveLength(2)
    expect(result.deadData.find((d) => d.store.includes('api_keys'))?.count).toBe(1)
    expect(result.deadData.find((d) => d.store.includes('customer_user_sessions'))?.count).toBe(2)
    expect(result.verdict).toBe('NOT READY')
    expect(result.remediations.some((r) => r.category === 'manual_repair' && r.store.includes('customer_user_sessions'))).toBe(true)
  })

  it('routes unmapped stores strictly to #11818 scope vs manual repair', () => {
    expect(isEligibleForUnmappedRotation({
      tableName: 'module_configs',
      columnName: 'value_json',
      row: { tenant_id: TENANT_A, module_id: 'agent_orchestrator', name: 'web_search' },
      jsonPath: ['adapterOptions', 'brave', 'apiKey'],
    })).toBe(true)
    expect(isEligibleForUnmappedRotation({
      tableName: 'module_configs',
      columnName: 'value_json',
      row: { tenant_id: TENANT_A, module_id: 'other_module', name: 'web_search' },
      jsonPath: ['adapterOptions', 'brave', 'apiKey'],
    })).toBe(false)
    expect(isEligibleForUnmappedRotation({
      tableName: 'custom_entities_storage',
      columnName: 'doc',
      row: { tenant_id: TENANT_A },
      jsonPath: ['secret'],
      hasActiveCustomFieldDef: false,
    })).toBe(false)
    expect(isEligibleForUnmappedRotation({
      tableName: 'custom_entities_storage',
      columnName: 'doc',
      row: { tenant_id: TENANT_A },
      jsonPath: ['secret'],
      hasActiveCustomFieldDef: true,
    })).toBe(true)
  })

  it('emits INCOMPLETE when a registered KmsReadinessSource reports incomplete (fail-closed contract)', async () => {
    const stubSource = {
      id: 'agent_orchestrator',
      ownsTables: ['public.agent_spans'],
      async *scan() {
        yield {
          kind: 'incomplete' as const,
          store: 'public.agent_spans.attributes (om.content.*)',
          reason: 'Phase 2 agent artifact inspection not yet implemented',
        }
      },
    }
    const result = await runKmsReadinessCheck({
      query: createFakeQuery([]),
      loadedModuleIds: ['agent_orchestrator'],
      entityMetadata: [],
      systemScopedEntityIds: new Set(),
      sources: [stubSource],
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({}),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    })
    expect(result.verdict).toBe('INCOMPLETE')
    expect(result.exitCode).toBe(1)
    expect(result.incomplete.some((i) => i.reason.includes('Phase 2 agent artifact inspection not yet implemented'))).toBe(true)
  })

  it('aborts cleanly on missing Vault registration, unavailable preflight, bad_route, and denied without counting fallback_only', async () => {
    const missingReg = await runKmsReadinessCheck({
      query: createFakeQuery([]),
      loadedModuleIds: [],
      entityMetadata: [],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => { throw new KmsDriverError('not_registered', 'missing') },
      encryptionEnabled: () => true,
    })
    expect(missingReg.exitCode).toBe(1)
    expect(missingReg.abortReason).toContain('not registered')

    const failedPreflight = await runKmsReadinessCheck({
      query: createFakeQuery([]),
      loadedModuleIds: [],
      entityMetadata: [],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({}, { ok: false, check: 'health', code: 'unavailable' }),
      encryptionEnabled: () => true,
    })
    expect(failedPreflight.exitCode).toBe(1)
    expect(formatKmsReadinessReport(failedPreflight)).toContain('unverifiable')
    expect(failedPreflight.buckets).toEqual([])

    const dek = generateDek()
    const badRoute = await runKmsReadinessCheck({
      query: createFakeQuery([{
        schemaName: 'public',
        tableName: 'customer_people',
        pkColumns: ['id'],
        hasTenantId: true,
        columns: [{ columnName: 'first_name', udtName: 'text' }],
        rows: [{ id: '1', tenant_id: TENANT_A, first_name: encryptWithAesGcm('x', dek).raw }],
      }]),
      loadedModuleIds: ['customers'],
      entityMetadata: [{ schemaName: 'public', tableName: 'customer_people', entityId: 'customers:customer_person_profile', encryptedColumns: new Set(['first_name']) }],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'wrong/data' }),
      createVaultReader: () => makeFakeVaultReader({
        [TENANT_A]: new StrictVaultKeyError('bad_route', 'no handler'),
      }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
    })
    expect(badRoute.exitCode).toBe(1)
    expect(badRoute.abortReason).toContain('the configured mount does not exist')
    expect(badRoute.buckets).toEqual([])
  })

  it('Step 0 regression: rotateUnmappedStores rotates a tenant with no Vault key when targetKey provisions on demand', async () => {
    const oldKey = generateDek()
    const provisionedKey = generateDek()
    const cipher = encryptWithAesGcm('custom-secret', oldKey).raw
    let executedUpdates = 0
    let targetRequested = 0

    const conn = {
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('to_regclass')) {
          return [{ relation: params[0] === 'public.custom_field_values' ? 'public.custom_field_values' : null }]
        }
        if (sql.includes('SELECT DISTINCT')) {
          return [{ tenantId: TENANT_A, organizationId: null }]
        }
        if (/^\s*UPDATE\s+/i.test(sql)) {
          executedUpdates += 1
          return [{ id: 'cf-row-1' }]
        }
        if (sql.includes('octet_length') || sql.includes('LIMIT 1')) {
          return []
        }
        if (sql.includes('SELECT') && sql.includes('"id"')) {
          return [{ id: 'cf-row-1', value_text: cipher, value_multiline: null }]
        }
        return []
      },
    }

    const updated = await rotateUnmappedStores({
      scope: { tenantId: TENANT_A, organizationId: null },
      connection: conn,
      dryRun: false,
      previousKey: async () => oldKey,
      targetKey: async () => {
        targetRequested += 1
        return provisionedKey
      },
      beforeBatch: async () => undefined,
    })

    expect(targetRequested).toBe(1)
    expect(updated).toBe(1)
    expect(executedUpdates).toBe(1)
  })

  it('propagates Vault read errors from nested serialized JSON instead of swallowing them as parse errors', async () => {
    const innerEnvelope = encryptWithAesGcm('secret', generateDek()).raw
    const serializedJson = JSON.stringify({ nested: { secret: innerEnvelope } })

    const plainJsonDenied = await runKmsReadinessCheck({
      query: createFakeQuery([
        {
          schemaName: 'public',
          tableName: 'module_configs',
          pkColumns: ['id'],
          hasTenantId: true,
          columns: [{ columnName: 'value_json', udtName: 'text' }],
          rows: [{ id: 'mc1', tenant_id: TENANT_A, value_json: serializedJson }],
        },
      ]),
      loadedModuleIds: ['configs'],
      entityMetadata: [
        {
          schemaName: 'public',
          tableName: 'module_configs',
          entityId: 'configs:module_config',
          encryptedColumns: new Set(),
        },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({
        [TENANT_A]: new StrictVaultKeyError('denied', 'permission denied'),
      }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
    })

    expect(plainJsonDenied.verdict).toBe('INCOMPLETE')
    expect(plainJsonDenied.exitCode).toBe(1)
    expect(plainJsonDenied.abortReason).toContain('Vault denied access')

    // Also cover decrypted Vault-sealed JSON plaintext whose inner key lookup fails transiently.
    const vaultKeyA = generateDek()
    const outerVault = encryptWithAesGcm(
      JSON.stringify({ __om_encrypted_credentials_blob_v1: innerEnvelope }),
      vaultKeyA,
    ).raw
    let readCount = 0
    const decryptedJsonUnavailable = await runKmsReadinessCheck({
      query: createFakeQuery([
        {
          schemaName: 'public',
          tableName: 'integration_credentials',
          pkColumns: ['id'],
          hasTenantId: true,
          columns: [{ columnName: 'credentials', udtName: 'text' }],
          rows: [{ id: 'ic1', tenant_id: TENANT_A, credentials: outerVault }],
        },
      ]),
      loadedModuleIds: ['integrations'],
      entityMetadata: [
        {
          schemaName: 'public',
          tableName: 'integration_credentials',
          entityId: 'integrations:integration_credentials',
          encryptedColumns: new Set(['credentials']),
        },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => ({
        preflight: async () => ({ ok: true }),
        readKey: async () => {
          readCount += 1
          if (readCount === 1) return { status: 'ok', key: vaultKeyA }
          throw new StrictVaultKeyError('unavailable', 'vault unreachable')
        },
        close: () => undefined,
      }),
      resolveDerivedSecret: () => ({ secret: FALLBACK_SECRET, source: 'explicit', envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' }),
      encryptionEnabled: () => true,
    })

    expect(decryptedJsonUnavailable.verdict).toBe('INCOMPLETE')
    expect(decryptedJsonUnavailable.exitCode).toBe(1)
    expect(decryptedJsonUnavailable.abortReason).toContain('unavailable')
  })

  it('fails closed as INCOMPLETE when a registered kmsReadinessSource fails to resolve or has an invalid shape', async () => {
    const sources = discoverKmsReadinessSourcesFromContainer({
      registrations: {
        'kmsReadinessSource:agent_orchestrator': {},
        'kmsReadinessSource:broken_shape': {},
      },
      resolve: (name) => {
        if (name === 'kmsReadinessSource:agent_orchestrator') {
          throw new Error('DI registration failed')
        }
        return { id: 'broken_shape' }
      },
    })

    expect(sources).toHaveLength(2)

    const result = await runKmsReadinessCheck({
      query: createFakeQuery([
        {
          schemaName: 'public',
          tableName: 'agent_runs',
          pkColumns: ['id'],
          hasTenantId: true,
          columns: [{ columnName: 'output_artifact_key', udtName: 'text' }],
          rows: [{ id: 'run-1', tenant_id: TENANT_A, output_artifact_key: 's3://bucket/run-1.json' }],
        },
      ]),
      loadedModuleIds: ['agent_orchestrator'],
      entityMetadata: [
        {
          schemaName: 'public',
          tableName: 'agent_runs',
          entityId: 'agent_orchestrator:agent_run',
          encryptedColumns: new Set(),
        },
      ],
      systemScopedEntityIds: new Set(),
      sources,
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({}),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    })

    expect(result.verdict).toBe('INCOMPLETE')
    expect(result.exitCode).toBe(1)
    expect(result.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          store: 'kmsReadinessSource:agent_orchestrator',
          reason: expect.stringContaining('DI registration failed'),
        }),
        expect.objectContaining({
          store: 'kmsReadinessSource:broken_shape',
          reason: expect.stringContaining('invalid KmsReadinessSource shape'),
        }),
      ]),
    )
  })

  it('reports INCOMPLETE (exit 1) when JSON nesting exceeds MAX_JSON_DEPTH (64) instead of silently skipping deep envelopes', async () => {
    const vaultKeyA = generateDek()
    const deepEnvelope = encryptWithAesGcm('deep-secret', generateDek()).raw
    let deepPayload: unknown = deepEnvelope
    for (let i = 0; i < 66; i += 1) {
      deepPayload = { level: deepPayload }
    }

    const deepResult = await runKmsReadinessCheck({
      query: createFakeQuery([
        {
          schemaName: 'public',
          tableName: 'custom_entities_storage',
          pkColumns: ['id'],
          hasTenantId: true,
          columns: [{ columnName: 'doc', udtName: 'jsonb' }],
          rows: [{ id: 'd1', tenant_id: TENANT_A, doc: deepPayload }],
        },
      ]),
      loadedModuleIds: ['entities'],
      entityMetadata: [
        {
          schemaName: 'public',
          tableName: 'custom_entities_storage',
          entityId: 'entities:custom_entity_storage',
          encryptedColumns: new Set(),
        },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: vaultKeyA } }),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    })

    expect(deepResult.verdict).toBe('INCOMPLETE')
    expect(deepResult.exitCode).toBe(1)
    expect(deepResult.incomplete).toEqual([
      {
        store: 'public.custom_entities_storage.doc',
        reason: 'Nested value exceeded maximum JSON inspection depth (64)',
      },
    ])

    // Values at depth <= 64 remain inspectable and report READY when Vault-sealed.
    let withinBoundPayload: unknown = encryptWithAesGcm('ok-secret', vaultKeyA).raw
    for (let i = 0; i < 64; i += 1) {
      withinBoundPayload = { level: withinBoundPayload }
    }
    const okResult = await runKmsReadinessCheck({
      query: createFakeQuery([
        {
          schemaName: 'public',
          tableName: 'custom_entities_storage',
          pkColumns: ['id'],
          hasTenantId: true,
          columns: [{ columnName: 'doc', udtName: 'jsonb' }],
          rows: [{ id: 'd2', tenant_id: TENANT_A, doc: withinBoundPayload }],
        },
      ]),
      loadedModuleIds: ['entities'],
      entityMetadata: [
        {
          schemaName: 'public',
          tableName: 'custom_entities_storage',
          entityId: 'entities:custom_entity_storage',
          encryptedColumns: new Set(),
        },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: vaultKeyA } }),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    })
    expect(okResult.verdict).toBe('READY')
    expect(okResult.exitCode).toBe(0)
    expect(okResult.incomplete).toEqual([])
  })

  it('paginates composite-PK tables via tuple keyset pagination instead of marking them INCOMPLETE', async () => {
    const vaultKeyA = generateDek()
    const tables: FakeTableDef[] = [
      {
        schemaName: 'public',
        tableName: 'calendar_sync_series_identities',
        pkColumns: ['connection_id', 'series_external_id'],
        hasTenantId: true,
        columns: [{ columnName: 'ical_uid', udtName: 'text' }],
        rows: [
          { connection_id: 'conn-1', series_external_id: 'ext-a', tenant_id: TENANT_A, ical_uid: encryptWithAesGcm('uid-1', vaultKeyA).raw },
          { connection_id: 'conn-1', series_external_id: 'ext-b', tenant_id: TENANT_A, ical_uid: encryptWithAesGcm('uid-2', vaultKeyA).raw },
          { connection_id: 'conn-2', series_external_id: 'ext-a', tenant_id: TENANT_A, ical_uid: encryptWithAesGcm('uid-3', vaultKeyA).raw },
        ],
      },
    ]

    const result = await runKmsReadinessCheck({
      query: createFakeQuery(tables),
      batchSize: 1,
      loadedModuleIds: ['calendar_sync'],
      entityMetadata: [
        {
          schemaName: 'public',
          tableName: 'calendar_sync_series_identities',
          entityId: 'calendar_sync:calendar_series_identity',
          encryptedColumns: new Set(),
        },
      ],
      systemScopedEntityIds: new Set(),
      resolveVaultSettings: async () => ({ vaultAddr: 'http://vault.test', vaultToken: 'tok', mountPath: 'secret/data' }),
      createVaultReader: () => makeFakeVaultReader({ [TENANT_A]: { status: 'ok', key: vaultKeyA } }),
      resolveDerivedSecret: () => null,
      encryptionEnabled: () => true,
    })

    expect(result.verdict).toBe('READY')
    expect(result.exitCode).toBe(0)
    expect(result.rowsScanned).toBe(3)
    expect(result.incomplete).toEqual([])
    expect(result.buckets).toEqual([
      expect.objectContaining({
        tenantKey: TENANT_A,
        store: 'public.calendar_sync_series_identities.ical_uid',
        vault: 3,
      }),
    ])
  })
})
