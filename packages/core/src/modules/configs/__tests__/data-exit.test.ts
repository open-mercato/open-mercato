import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import configsDataExit from '../data-exit'
import configsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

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

function loadConfigsOrmAndSnapshot() {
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
      entityId: `configs:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('configs data-exit GDPR return declaration', () => {
  it('validates against the shared contract, preserves standard export parity, and keeps privacy registration intact', () => {
    const validated = validateDataExitDeclaration('configs', configsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'configs', declaration: configsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('configs')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(configsPrivacy.dataClasses).toEqual([])
    expect(configsPrivacy.exemptTables).toEqual({
      module_configs: expect.objectContaining({ reason: expect.any(String) }),
    })
  })

  it('covers 100% of configs ORM entities and snapshot tables with safe scoping metadata', () => {
    const { entities, snapshotTables } = loadConfigsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const declaredEntities = configsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual(['configs:module_config'])

    const entry = entities[0]
    const policy = declaredEntities['configs:module_config']
    const physicalColumns = new Set(Object.keys(entry.table.columns))

    // Nullable tenant_id / organization_id: instance-global defaults (tenant_id IS NULL)
    // are excluded by tenant scoping, and org runs never leak organization_id IS NULL rows.
    expect(physicalColumns.has('tenant_id')).toBe(true)
    expect(physicalColumns.has('organization_id')).toBe(true)
    expect(entry.table.columns.tenant_id.nullable).toBe(true)
    expect(entry.table.columns.organization_id.nullable).toBe(true)

    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(entry.table.columns[field].type).not.toBe('bytea')
    }
    expect(policy.allowNestedPaths).toBeUndefined()
  })

  it('projects scalar retention configuration and primitive arrays while failing closed on unreviewed JSON objects', () => {
    const retentionRow = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        module_id: 'audit_logs',
        name: 'retention.actionLogDays',
        value_json: 365,
        organization_id: null,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      configsDataExit.gdprReturn!.entities!['configs:module_config'],
    )
    expect(retentionRow.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      module_id: 'audit_logs',
      name: 'retention.actionLogDays',
      value_json: 365,
      organization_id: null,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(retentionRow.omittedFields).toEqual(['extra_column', 'tenant_id'])

    const unsetRetentionRow = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        module_id: 'sales',
        name: 'retention.commercialRecordsDays',
        value_json: null,
        organization_id: null,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      configsDataExit.gdprReturn!.entities!['configs:module_config'],
    )
    expect(unsetRetentionRow.projected.value_json).toBeNull()
    expect(unsetRetentionRow.omittedFields).toEqual(['tenant_id'])

    const localesRow = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        module_id: 'translations',
        name: 'supported_locales',
        value_json: ['en', 'de', 'pl'],
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      configsDataExit.gdprReturn!.entities!['configs:module_config'],
    )
    expect(localesRow.projected.value_json).toEqual(['en', 'de', 'pl'])
    expect(localesRow.omittedFields).toEqual(['tenant_id'])

    // Unreviewed plain JSON objects (e.g. OTEL export config, ACL sync fingerprints)
    // are dropped fail-closed by projectGdprReturnRecord without exposing any nested keys.
    const opaqueObjectRow = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        module_id: 'agent_orchestrator',
        name: 'otel_export',
        value_json: {
          endpoint: 'https://internal.telemetry.example',
          headers: { authorization: 'Bearer OMIT_OTEL_SECRET' },
        },
        organization_id: null,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      configsDataExit.gdprReturn!.entities!['configs:module_config'],
    )
    expect(opaqueObjectRow.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      module_id: 'agent_orchestrator',
      name: 'otel_export',
      organization_id: null,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(opaqueObjectRow.omittedFields).toEqual(['tenant_id', 'value_json'])
    expect(JSON.stringify(opaqueObjectRow.projected)).not.toContain('OMIT_OTEL_SECRET')
    expect(JSON.stringify(opaqueObjectRow.projected)).not.toContain(TENANT_ID)
  })
})
