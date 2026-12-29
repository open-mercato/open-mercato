import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { buildDataExitPlan } from '../../data_exit/lib/planner'
import type { TableDescriptor } from '../../data_exit/lib/scope'
import { DENIED_TABLES } from '../../data_exit/lib/secretsDenylist'
import encryptionKeysDataExit from '../data-exit'
import encryptionKeysPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

const EXPECTED_EXCLUDED_ENTITIES = [
  'encryption_keys:enterprise_kms_binding',
  'encryption_keys:enterprise_kms_dek_envelope',
  'encryption_keys:enterprise_kms_maintenance_checkpoint',
  'encryption_keys:enterprise_kms_scope',
]

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadEncryptionKeysOrmAndSnapshot() {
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
      entityId: `encryption_keys:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadEncryptionKeysOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'encryption_keys',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('encryption_keys data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays strictly declarative, and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('encryption_keys', encryptionKeysDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'encryption_keys', declaration: encryptionKeysDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('encryption_keys')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    for (const entityId of EXPECTED_EXCLUDED_ENTITIES) {
      expect(validated.exclude![entityId].reason.length).toBeGreaterThan(10)
    }

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy exemptions unchanged.
    expect(encryptionKeysPrivacy.dataClasses).toEqual([])
    expect(Object.keys(encryptionKeysPrivacy.exemptTables ?? {}).sort()).toEqual([
      'enterprise_kms_bindings',
      'enterprise_kms_dek_envelopes',
      'enterprise_kms_maintenance_checkpoints',
      'enterprise_kms_scopes',
    ])
  })

  it('classifies 100% of encryption_keys ORM entities and snapshot tables as cryptographic/key-material policy exemptions', () => {
    const { entities, snapshotTables } = loadEncryptionKeysOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    expect(entities.map((entry) => entry.entityId).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)

    for (const entry of entities) {
      expect(entry.tableName in DENIED_TABLES).toBe(true)
      expect(encryptionKeysDataExit.exclude?.[entry.entityId]).toBeDefined()
      expect(entry.table.columns.tenant_id).toBeUndefined()
      expect(entry.table.columns.organization_id).toBeUndefined()
    }

    const byTable = new Map(entities.map((entry) => [entry.tableName, entry.table]))
    expect(byTable.get('enterprise_kms_bindings')?.columns.allowed_kek_refs).toBeDefined()
    expect(byTable.get('enterprise_kms_bindings')?.columns.maintenance_fence_reason).toBeDefined()
    expect(byTable.get('enterprise_kms_scopes')?.columns.logical_key_id).toBeDefined()
    expect(byTable.get('enterprise_kms_dek_envelopes')?.columns.wrapped_dek_blob).toBeDefined()
    expect(byTable.get('enterprise_kms_dek_envelopes')?.columns.kek_ref).toBeDefined()
    expect(byTable.get('enterprise_kms_dek_envelopes')?.columns.context_digest).toBeDefined()
    expect(byTable.get('enterprise_kms_maintenance_checkpoints')?.columns.scope_inventory).toBeDefined()
    expect(byTable.get('enterprise_kms_maintenance_checkpoints')?.columns.recovery_artifact_ref).toBeDefined()
  })

  it('plans zero unresolved sources, zero exported items/external objects, and preserves exact standard Data Exit parity', () => {
    const tables = toTableDescriptors()
    const declarations = [{ moduleId: 'encryption_keys', ...encryptionKeysDataExit }]

    for (const scope of [
      { tenantId: TENANT_ID, organizationId: null },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    ]) {
      const gdprPlan = buildDataExitPlan({
        tables,
        declarations,
        scope,
        profile: 'gdpr_return',
      })
      expect(gdprPlan.unresolvedSources).toEqual([])
      expect(gdprPlan.items).toEqual([])
      expect(gdprPlan.externalObjectSources).toEqual([])
      expect(
        gdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`).sort(),
      ).toEqual([
        'encryption_keys:enterprise_kms_binding:credential_table',
        'encryption_keys:enterprise_kms_dek_envelope:credential_table',
        'encryption_keys:enterprise_kms_maintenance_checkpoint:credential_table',
        'encryption_keys:enterprise_kms_scope:credential_table',
      ])

      const standardWithDecl = buildDataExitPlan({
        tables,
        declarations,
        scope,
        profile: 'standard',
      })
      const standardWithoutDecl = buildDataExitPlan({
        tables,
        declarations: [],
        scope,
        profile: 'standard',
      })
      expect(standardWithDecl.items).toEqual(standardWithoutDecl.items)
      expect(standardWithDecl.skipped).toEqual(standardWithoutDecl.skipped)
      expect(standardWithDecl.policyExemptions).toEqual(standardWithoutDecl.policyExemptions)
    }
  })
})
