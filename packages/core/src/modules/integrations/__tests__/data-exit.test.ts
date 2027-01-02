import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import integrationsDataExit from '../data-exit'
import integrationsEncryptionMaps from '../encryption'
import integrationsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_EXCLUDED_ENTITIES = [
  'integrations:integration_credentials',
]

const EXPECTED_PROJECTED_ENTITIES = [
  'integrations:integration_log',
  'integrations:integration_state',
  'integrations:sync_external_id_mapping',
]

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string; nullable?: boolean }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadIntegrationsOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `integrations:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('integrations data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('integrations', integrationsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'integrations', declaration: integrationsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('integrations')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(Object.keys(validated.gdprReturn?.entities ?? {}).sort()).toEqual(EXPECTED_PROJECTED_ENTITIES)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(integrationsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'integrations.user_credentials',
        subjectKinds: ['auth:user'],
        handler: 'integrationsPrivacyHandler',
        eraseMode: 'delete',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
    expect(Object.keys(integrationsPrivacy.exemptTables ?? {}).sort()).toEqual([
      'integration_logs',
      'integration_states',
      'sync_external_id_mappings',
    ])
  })

  it('covers 100% of integrations ORM entities and migration snapshot tables with disjoint policies and strict scoping', () => {
    const { entities, snapshotTables } = loadIntegrationsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = integrationsDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = integrationsDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    // Encrypted credential entity must stay excluded, and any projected entity
    // carrying encrypted fields must omit every encrypted column from allowFields.
    expect('integrations:integration_credentials' in excludedEntities).toBe(true)
    for (const map of integrationsEncryptionMaps) {
      if (map.entityId in excludedEntities) continue
      const policy = declaredEntities[map.entityId]
      expect(policy).toBeDefined()
      for (const fieldDef of map.fields) {
        expect(policy.allowFields).not.toContain(fieldDef.field)
      }
    }

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every integrations table carries non-null tenant_id and non-null organization_id.
      expect(entry.table.columns.tenant_id?.nullable).toBe(false)
      expect(entry.table.columns.organization_id?.nullable).toBe(false)

      if (entry.entityId in excludedEntities) {
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('credentials')
        expect(field).not.toBe('credential_key')
        expect(field).not.toBe('payload')
        expect(field).not.toBe('message')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
    }
  })

  it('projects safe integration state, external ID mappings, and log metadata while omitting unredacted log messages, opaque payloads, and tenant_id', () => {
    const stateProjected = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000001',
        integration_id: 'sync_shopify',
        is_enabled: true,
        api_version: '2026-04',
        reauth_required: false,
        last_health_status: 'healthy',
        last_health_checked_at: '2026-12-10T10:00:00.000Z',
        last_health_latency_ms: 142,
        enabled_at: '2026-11-01T08:00:00.000Z',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { token: 'OMIT_STATE_EXTRA' },
      },
      integrationsDataExit.gdprReturn!.entities!['integrations:integration_state'],
    )
    expect(stateProjected.projected).toEqual({
      id: '10000000-0000-4000-8000-000000000001',
      integration_id: 'sync_shopify',
      is_enabled: true,
      api_version: '2026-04',
      reauth_required: false,
      last_health_status: 'healthy',
      last_health_checked_at: '2026-12-10T10:00:00.000Z',
      last_health_latency_ms: 142,
      enabled_at: '2026-11-01T08:00:00.000Z',
      organization_id: ORG_ID,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
      deleted_at: null,
    })
    expect(stateProjected.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
    expect(JSON.stringify(stateProjected.projected)).not.toContain('OMIT_STATE_EXTRA')
    expect(JSON.stringify(stateProjected.projected)).not.toContain(TENANT_ID)

    const mappingProjected = projectGdprReturnRecord(
      {
        id: '20000000-0000-4000-8000-000000000001',
        integration_id: 'sync_shopify',
        internal_entity_type: 'catalog:catalog_product',
        internal_entity_id: '30000000-0000-4000-8000-000000000001',
        external_id: 'gid://shopify/Product/987654321',
        sync_status: 'synced',
        last_synced_at: '2026-12-10T10:05:00.000Z',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-11-02T09:00:00.000Z',
        updated_at: '2026-12-10T10:05:00.000Z',
        deleted_at: null,
      },
      integrationsDataExit.gdprReturn!.entities!['integrations:sync_external_id_mapping'],
    )
    expect(mappingProjected.projected).toEqual({
      id: '20000000-0000-4000-8000-000000000001',
      integration_id: 'sync_shopify',
      internal_entity_type: 'catalog:catalog_product',
      internal_entity_id: '30000000-0000-4000-8000-000000000001',
      external_id: 'gid://shopify/Product/987654321',
      sync_status: 'synced',
      last_synced_at: '2026-12-10T10:05:00.000Z',
      organization_id: ORG_ID,
      created_at: '2026-11-02T09:00:00.000Z',
      updated_at: '2026-12-10T10:05:00.000Z',
      deleted_at: null,
    })
    expect(mappingProjected.omittedFields).toEqual(['tenant_id'])

    const logProjected = projectGdprReturnRecord(
      {
        id: '40000000-0000-4000-8000-000000000001',
        integration_id: 'sync_shopify',
        run_id: '50000000-0000-4000-8000-000000000001',
        scope_entity_type: 'catalog:catalog_product',
        scope_entity_id: '30000000-0000-4000-8000-000000000001',
        level: 'error',
        message: 'Provider HTTP 401: Authorization Bearer LIVE_PROVIDER_SECRET failed',
        code: 'SYNC_AUTH_FAILED',
        payload: { rawRequestHeaders: { authorization: 'Bearer LIVE_PROVIDER_SECRET' }, failedItem: { email: 'raw@example.com' } },
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-10T10:06:00.000Z',
      },
      integrationsDataExit.gdprReturn!.entities!['integrations:integration_log'],
    )
    expect(logProjected.projected).toEqual({
      id: '40000000-0000-4000-8000-000000000001',
      integration_id: 'sync_shopify',
      run_id: '50000000-0000-4000-8000-000000000001',
      scope_entity_type: 'catalog:catalog_product',
      scope_entity_id: '30000000-0000-4000-8000-000000000001',
      level: 'error',
      code: 'SYNC_AUTH_FAILED',
      organization_id: ORG_ID,
      created_at: '2026-12-10T10:06:00.000Z',
    })
    expect(logProjected.omittedFields).toEqual(['message', 'payload', 'tenant_id'])
    const serializedLog = JSON.stringify(logProjected.projected)
    expect(serializedLog).not.toContain('LIVE_PROVIDER_SECRET')
    expect(serializedLog).not.toContain('raw@example.com')
    expect(serializedLog).not.toContain(TENANT_ID)
  })
})
