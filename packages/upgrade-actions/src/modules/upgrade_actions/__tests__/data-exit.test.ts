import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import upgradeActionsDataExit from '../data-exit'
import upgradeActionsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'upgrade_actions:upgrade_action_run',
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

function loadUpgradeActionsOrmAndSnapshot() {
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
      entityId: `upgrade_actions:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('upgrade_actions data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy intact', () => {
    const validated = validateDataExitDeclaration('upgrade_actions', upgradeActionsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'upgrade_actions', declaration: upgradeActionsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('upgrade_actions')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(upgradeActionsPrivacy.dataClasses).toEqual([])
    expect(Object.keys(upgradeActionsPrivacy.exemptTables ?? {}).sort()).toEqual([
      'upgrade_action_runs',
    ])
  })

  it('covers 100% of upgrade_actions ORM entities and snapshot tables with strict tenant and organization scoping', () => {
    const { entities, snapshotTables } = loadUpgradeActionsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const declaredEntities = upgradeActionsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).toBeFalsy()
      expect(entry.table.columns.organization_id.nullable).toBeFalsy()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('projects upgrade_action_run ledger fields and omits tenant_id and unknown columns', () => {
    const projection = projectGdprReturnRecord(
      {
        id: RUN_ID,
        version: '0.10.0',
        action_id: 'configs.register-retention-schedules',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        completed_at: '2026-12-14T12:00:00.000Z',
        created_at: '2026-12-14T12:00:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      upgradeActionsDataExit.gdprReturn!.entities!['upgrade_actions:upgrade_action_run'],
    )

    expect(projection.projected).toEqual({
      id: RUN_ID,
      version: '0.10.0',
      action_id: 'configs.register-retention-schedules',
      organization_id: ORG_ID,
      completed_at: '2026-12-14T12:00:00.000Z',
      created_at: '2026-12-14T12:00:00.000Z',
    })
    expect(projection.omittedFields).toEqual([
      'extra_column',
      'tenant_id',
    ])
    expect(JSON.stringify(projection.projected)).not.toContain('OMIT_EXTRA')
  })
})
