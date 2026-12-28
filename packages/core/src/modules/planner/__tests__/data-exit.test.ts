import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import plannerDataExit from '../data-exit'
import plannerPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Primitive ISO-date string[] JSONB column on planner_availability_rules.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['exdates'])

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

function loadPlannerOrmAndSnapshot() {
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
      entityId: `planner:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('planner data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy registration intact', () => {
    const validated = validateDataExitDeclaration('planner', plannerDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'planner', declaration: plannerDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('planner')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(plannerPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'planner.member_rules',
        handler: 'plannerPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of planner ORM entities and migration snapshot tables with strict tenant+org isolation and safe columns', () => {
    const { entities, snapshotTables } = loadPlannerOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = plannerDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'planner:planner_availability_rule',
      'planner:planner_availability_rule_set',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('projects availability rule sets and rules while omitting tenant_id and unreviewed fields', () => {
    const ruleSetProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'Standard EU Workweek',
        description: 'Mon-Fri 09:00-17:00 CET',
        timezone: 'Europe/Warsaw',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        unreviewed_extra: 'OMIT_ME',
      },
      plannerDataExit.gdprReturn!.entities!['planner:planner_availability_rule_set'],
    )
    expect(ruleSetProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      name: 'Standard EU Workweek',
      description: 'Mon-Fri 09:00-17:00 CET',
      timezone: 'Europe/Warsaw',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(ruleSetProjection.omittedFields).toEqual(['tenant_id', 'unreviewed_extra'])

    const ruleProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        subject_type: 'member',
        subject_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        timezone: 'Europe/Warsaw',
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
        exdates: ['2026-12-25', '2026-12-26'],
        kind: 'availability',
        note: 'Core consulting hours',
        unavailability_reason_entry_id: null,
        unavailability_reason_value: null,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        opaque_blob: { secret: 'OMIT_BLOB' },
      },
      plannerDataExit.gdprReturn!.entities!['planner:planner_availability_rule'],
    )
    expect(ruleProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      organization_id: ORG_ID,
      subject_type: 'member',
      subject_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      timezone: 'Europe/Warsaw',
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
      exdates: ['2026-12-25', '2026-12-26'],
      kind: 'availability',
      note: 'Core consulting hours',
      unavailability_reason_entry_id: null,
      unavailability_reason_value: null,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(ruleProjection.omittedFields).toEqual(['opaque_blob', 'tenant_id'])
  })
})
