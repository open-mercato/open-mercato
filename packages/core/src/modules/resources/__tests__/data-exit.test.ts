import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import resourcesDataExit from '../data-exit'
import resourcesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const RESOURCE_ID = '44444444-4444-4444-8444-444444444444'
const TAG_ID = '55555555-5555-4555-8555-555555555555'
const TYPE_ID = '66666666-6666-4666-8666-666666666666'
const RULE_SET_ID = '77777777-7777-4777-8777-777777777777'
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

function loadResourcesOrmAndSnapshot() {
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
      entityId: `resources:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('resources data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('resources', resourcesDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'resources', declaration: resourcesDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('resources')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(resourcesPrivacy.dataClasses).toEqual([])
    expect(Object.keys(resourcesPrivacy.exemptTables ?? {}).sort()).toEqual([
      'resources_resource_activities',
      'resources_resource_comments',
      'resources_resource_tag_assignments',
      'resources_resource_tags',
      'resources_resource_types',
      'resources_resources',
    ])
  })

  it('covers 100% of resources ORM entities and migration snapshot tables with strict tenant+org isolation and safe scalar columns', () => {
    const { entities, snapshotTables } = loadResourcesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(6)

    const declaredEntities = resourcesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'resources:resources_resource',
      'resources:resources_resource_activity',
      'resources:resources_resource_comment',
      'resources:resources_resource_tag',
      'resources:resources_resource_tag_assignment',
      'resources:resources_resource_type',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every resource table enforces strict non-null tenant_id and organization_id isolation.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }

      // Every physical column except tenant_id is explicitly allowlisted.
      expect(policy.allowFields.length).toBe(physicalColumns.size - 1)
      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('projects all 6 resource entities while omitting tenant_id and any unreviewed extra fields', () => {
    const entities = resourcesDataExit.gdprReturn!.entities!

    const typeResult = projectGdprReturnRecord(
      {
        id: TYPE_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'Meeting Room',
        description: 'Bookable office meeting room',
        appearance_icon: 'door-open',
        appearance_color: '#2563eb',
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
        unreviewed_extra: 'OMIT_TYPE',
      },
      entities['resources:resources_resource_type'],
    )
    expect(typeResult.projected).toEqual({
      id: TYPE_ID,
      organization_id: ORG_ID,
      name: 'Meeting Room',
      description: 'Bookable office meeting room',
      appearance_icon: 'door-open',
      appearance_color: '#2563eb',
      created_at: '2026-12-01T08:00:00.000Z',
      updated_at: '2026-12-01T08:00:00.000Z',
      deleted_at: null,
    })
    expect(typeResult.omittedFields).toEqual(['tenant_id', 'unreviewed_extra'])

    const resourceResult = projectGdprReturnRecord(
      {
        id: RESOURCE_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'Boardroom A',
        description: 'Main floor conference room',
        resource_type_id: TYPE_ID,
        capacity: 12,
        capacity_unit_value: 'seats',
        capacity_unit_name: 'Seats',
        capacity_unit_color: '#0ea5e9',
        capacity_unit_icon: 'users',
        appearance_icon: 'building',
        appearance_color: '#1e293b',
        is_active: true,
        availability_rule_set_id: RULE_SET_ID,
        custom_fieldset_code: 'room_specs',
        created_at: '2026-12-01T09:00:00.000Z',
        updated_at: '2026-12-02T09:00:00.000Z',
        deleted_at: null,
        opaque_blob: { secret: 'OMIT_RESOURCE_BLOB' },
      },
      entities['resources:resources_resource'],
    )
    expect(resourceResult.projected).toEqual({
      id: RESOURCE_ID,
      organization_id: ORG_ID,
      name: 'Boardroom A',
      description: 'Main floor conference room',
      resource_type_id: TYPE_ID,
      capacity: 12,
      capacity_unit_value: 'seats',
      capacity_unit_name: 'Seats',
      capacity_unit_color: '#0ea5e9',
      capacity_unit_icon: 'users',
      appearance_icon: 'building',
      appearance_color: '#1e293b',
      is_active: true,
      availability_rule_set_id: RULE_SET_ID,
      custom_fieldset_code: 'room_specs',
      created_at: '2026-12-01T09:00:00.000Z',
      updated_at: '2026-12-02T09:00:00.000Z',
      deleted_at: null,
    })
    expect(resourceResult.omittedFields).toEqual(['opaque_blob', 'tenant_id'])

    const commentResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        resource_id: RESOURCE_ID,
        body: 'Projector lamp replaced.',
        author_user_id: USER_ID,
        appearance_icon: 'message-square',
        appearance_color: '#64748b',
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      entities['resources:resources_resource_comment'],
    )
    expect(commentResult.projected.resource_id).toBe(RESOURCE_ID)
    expect(commentResult.projected.author_user_id).toBe(USER_ID)
    expect(commentResult.omittedFields).toEqual(['tenant_id'])

    const activityResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        resource_id: RESOURCE_ID,
        activity_type: 'maintenance',
        subject: 'Quarterly HVAC check',
        body: 'Filters inspected and cleared.',
        occurred_at: '2026-12-03T11:00:00.000Z',
        author_user_id: USER_ID,
        appearance_icon: 'wrench',
        appearance_color: '#f59e0b',
        created_at: '2026-12-03T11:05:00.000Z',
        updated_at: '2026-12-03T11:05:00.000Z',
        deleted_at: null,
      },
      entities['resources:resources_resource_activity'],
    )
    expect(activityResult.projected.activity_type).toBe('maintenance')
    expect(activityResult.omittedFields).toEqual(['tenant_id'])

    const tagResult = projectGdprReturnRecord(
      {
        id: TAG_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        slug: 'av-equipped',
        label: 'AV Equipped',
        color: '#10b981',
        description: 'Includes 4K display and conferencing camera',
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
      },
      entities['resources:resources_resource_tag'],
    )
    expect(tagResult.projected.slug).toBe('av-equipped')
    expect(tagResult.omittedFields).toEqual(['tenant_id'])

    const assignmentResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        tag_id: TAG_ID,
        resource_id: RESOURCE_ID,
        created_at: '2026-12-01T09:30:00.000Z',
        updated_at: '2026-12-01T09:30:00.000Z',
      },
      entities['resources:resources_resource_tag_assignment'],
    )
    expect(assignmentResult.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      organization_id: ORG_ID,
      tag_id: TAG_ID,
      resource_id: RESOURCE_ID,
      created_at: '2026-12-01T09:30:00.000Z',
      updated_at: '2026-12-01T09:30:00.000Z',
    })
    expect(assignmentResult.omittedFields).toEqual(['tenant_id'])
  })
})
