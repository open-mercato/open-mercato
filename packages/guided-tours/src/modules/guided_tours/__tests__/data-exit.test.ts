import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import guidedToursDataExit from '../data-exit'
import guidedToursPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const STATE_ID = '44444444-4444-4444-8444-444444444444'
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

function loadGuidedToursOrmAndSnapshot() {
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
      entityId: `guided_tours:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function findMissingOwnedEntitySources(
  entities: ReadonlyArray<{ entityId: string }>,
  declaration: {
    exclude?: Record<string, { reason: string }>
    gdprReturn?: { entities?: Record<string, unknown> }
  },
): string[] {
  const declared = new Set(Object.keys(declaration.gdprReturn?.entities ?? {}))
  const excluded = new Set(Object.keys(declaration.exclude ?? {}))
  return entities
    .map((entry) => entry.entityId)
    .filter((entityId) => !declared.has(entityId) && !excluded.has(entityId))
}

describe('guided_tours data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy intact', () => {
    const validated = validateDataExitDeclaration('guided_tours', guidedToursDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'guided_tours', declaration: guidedToursDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('guided_tours')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(guidedToursPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'guided_tours.tour_states',
        subjectKinds: ['auth:user'],
        tables: ['guided_tour_states'],
        handler: 'guidedToursPrivacyHandler',
        eraseMode: 'delete',
        identifierKinds: ['user_id'],
      }),
    ])
  })

  it('covers 100% of guided_tours ORM entities and snapshot tables with strict tenant+org scoping and safe columns', () => {
    const { entities, snapshotTables } = loadGuidedToursOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    expect(findMissingOwnedEntitySources(entities, guidedToursDataExit)).toEqual([])
    expect(findMissingOwnedEntitySources(entities, { gdprReturn: { entities: {} } })).toEqual([
      'guided_tours:guided_tour_state',
    ])

    expect(() =>
      validateDataExitDeclaration('guided_tours', {
        gdprReturn: { entities: { 'auth:user': { allowFields: ['id'] } } },
      }),
    ).toThrow(/owned by another module/)
    expect(() =>
      validateDataExitDeclaration('guided_tours', {
        gdprReturn: {
          externalObjects: [
            { id: 'attachments.files', kind: 'attachment', enumerate: async () => [] },
          ],
        },
      }),
    ).toThrow(/must be prefixed with its module id/)

    const declaredEntities = guidedToursDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual(['guided_tours:guided_tour_state'])

    const [entry] = entities
    const physicalColumns = new Set(Object.keys(entry.table.columns))
    expect(physicalColumns.has('tenant_id')).toBe(true)
    expect(entry.table.columns.tenant_id.nullable).not.toBe(true)
    expect(physicalColumns.has('organization_id')).toBe(true)
    expect(entry.table.columns.organization_id.nullable).not.toBe(true)

    const policy = declaredEntities[entry.entityId]
    expect(policy.allowNestedPaths).toBeUndefined()
    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(entry.table.columns[field].type).not.toBe('bytea')
      expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
    }

    // 13 allowlisted + 1 explicitly omitted (tenant_id) = 14 columns.
    expect(policy.allowFields.length).toBe(13)
    expect(physicalColumns.size).toBe(14)
  })

  it('projects guided_tour_state fields while omitting tenant_id and undeclared extras', () => {
    const policy = guidedToursDataExit.gdprReturn!.entities!['guided_tours:guided_tour_state']
    const result = projectGdprReturnRecord(
      {
        id: STATE_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        tour_id: 'workflows.first-run',
        tour_version: 2,
        status: 'completed',
        step_key: 'publish',
        started_at: '2026-12-01T10:00:00.000Z',
        completed_at: '2026-12-01T10:05:00.000Z',
        dismissed_at: null,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
        deleted_at: null,
        extra_opaque: { token: 'OMIT_TOUR_SECRET' },
      },
      policy,
    )

    expect(result.projected).toEqual({
      id: STATE_ID,
      organization_id: ORG_ID,
      user_id: USER_ID,
      tour_id: 'workflows.first-run',
      tour_version: 2,
      status: 'completed',
      step_key: 'publish',
      started_at: '2026-12-01T10:00:00.000Z',
      completed_at: '2026-12-01T10:05:00.000Z',
      dismissed_at: null,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:05:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
    expect(result.omittedNestedPaths).toEqual([])
    expect(JSON.stringify(result.projected)).not.toContain('OMIT_TOUR_SECRET')
  })
})
