import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import dashboardsDataExit from '../data-exit'
import dashboardsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const ROLE_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Primitive widget-id string[] JSONB column on role/user widget assignments.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['widget_ids_json'])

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

function loadDashboardsOrmAndSnapshot() {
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
      entityId: `dashboards:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('dashboards data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy registration intact', () => {
    const validated = validateDataExitDeclaration('dashboards', dashboardsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'dashboards', declaration: dashboardsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('dashboards')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(dashboardsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'dashboards.user_dashboards',
        handler: 'dashboardsPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of dashboards ORM entities and snapshot tables with tenant/org scoping and safe columns', () => {
    const { entities, snapshotTables } = loadDashboardsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(5)

    const declaredEntities = dashboardsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'dashboards:dashboard_attention_state',
      'dashboards:dashboard_layout',
      'dashboards:dashboard_role_widgets',
      'dashboards:dashboard_user_widgets',
      'dashboards:dashboard_view_share',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every dashboards table carries tenant_id + organization_id scoping columns.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('layout_json')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('omits opaque dashboard_layouts.layout_json while preserving role and user widget assignment lists', () => {
    const layoutProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        user_id: USER_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        layout_json: [
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            widgetId: 'analytics.kpi',
            order: 0,
            size: 'md',
            settings: { customSqlFilter: 'OMIT_WIDGET_SETTINGS', apiSecret: 'OMIT_SECRET' },
          },
        ],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      dashboardsDataExit.gdprReturn!.entities!['dashboards:dashboard_layout'],
    )
    expect(layoutProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      user_id: USER_ID,
      organization_id: ORG_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(layoutProjection.omittedFields).toEqual(['layout_json', 'tenant_id'])
    expect(JSON.stringify(layoutProjection.projected)).not.toContain('OMIT_WIDGET_SETTINGS')

    const roleWidgetsProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        role_id: ROLE_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        widget_ids_json: ['sales.revenue', 'customers.recent'],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      dashboardsDataExit.gdprReturn!.entities!['dashboards:dashboard_role_widgets'],
    )
    expect(roleWidgetsProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      role_id: ROLE_ID,
      organization_id: ORG_ID,
      widget_ids_json: ['sales.revenue', 'customers.recent'],
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(roleWidgetsProjection.omittedFields).toEqual(['tenant_id'])

    const userWidgetsProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        user_id: USER_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        mode: 'override',
        widget_ids_json: ['staff.timesheets'],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { token: 'OMIT_EXTRA' },
      },
      dashboardsDataExit.gdprReturn!.entities!['dashboards:dashboard_user_widgets'],
    )
    expect(userWidgetsProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      user_id: USER_ID,
      organization_id: ORG_ID,
      mode: 'override',
      widget_ids_json: ['staff.timesheets'],
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(userWidgetsProjection.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
  })

  it('returns view shares and attention states in full apart from the tenant scope root', () => {
    const viewShareProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        owner_user_id: USER_ID,
        preset_id: 'sales-overview',
        recipient_user_id: null,
        recipient_role_id: ROLE_ID,
        is_default: true,
        hidden_at: null,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      dashboardsDataExit.gdprReturn!.entities!['dashboards:dashboard_view_share'],
    )
    expect(viewShareProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      organization_id: ORG_ID,
      owner_user_id: USER_ID,
      preset_id: 'sales-overview',
      recipient_user_id: null,
      recipient_role_id: ROLE_ID,
      is_default: true,
      hidden_at: null,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(viewShareProjection.omittedFields).toEqual(['tenant_id'])

    const attentionStateProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        rule_id: 'sales.orders.overdue',
        state: 'snoozed',
        count_at_state: 4,
        snoozed_until: '2026-12-05T10:00:00.000Z',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      dashboardsDataExit.gdprReturn!.entities!['dashboards:dashboard_attention_state'],
    )
    expect(attentionStateProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
      organization_id: ORG_ID,
      user_id: USER_ID,
      rule_id: 'sales.orders.overdue',
      state: 'snoozed',
      count_at_state: 4,
      snoozed_until: '2026-12-05T10:00:00.000Z',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(attentionStateProjection.omittedFields).toEqual(['tenant_id'])
  })
})
