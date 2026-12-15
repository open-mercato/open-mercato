import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { pushOptionsSchema } from '../data/validators'
import notificationsDataExit from '../data-exit'
import notificationsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Primitive string[] JSONB column storing channel identifiers ('in_app', 'push', ...).
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['channels'])

// Tenant-only tables without organization_id (exported in tenant scope;
// policy-exempt as tenant_only_in_organization_scope in org scope).
const TENANT_ONLY_TABLES = new Set([
  'notification_types',
  'notification_type_overrides',
  'notification_preferences',
])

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

function loadNotificationsOrmAndSnapshot() {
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
      entityId: `notifications:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('notifications data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy registration intact', () => {
    const validated = validateDataExitDeclaration('notifications', notificationsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'notifications', declaration: notificationsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('notifications')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(notificationsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'notifications.user_notifications',
        handler: 'notificationsPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of notifications ORM entities and snapshot tables with exact scoping, column parity, and push_options schema lockstep', () => {
    const { entities, snapshotTables } = loadNotificationsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = notificationsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'notifications:notification',
      'notifications:notification_preference',
      'notifications:notification_type',
      'notifications:notification_type_override',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      if (TENANT_ONLY_TABLES.has(entry.tableName)) {
        expect(physicalColumns.has('organization_id')).toBe(false)
      } else {
        expect(physicalColumns.has('organization_id')).toBe(true)
      }

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }

    // Keep push_options leaf allowlist in lockstep with the reviewed keys of pushOptionsSchema.
    const notifPolicy = declaredEntities['notifications:notification']
    expect([...(notifPolicy.allowNestedPaths?.push_options ?? [])].sort()).toEqual(
      Object.keys(pushOptionsSchema.shape).sort(),
    )
  })

  it('projects safe notification fields and nested allowlists while omitting opaque maps, action_result, action commands, and passthrough push keys', () => {
    const notificationProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        recipient_user_id: USER_ID,
        type: 'sales.order.created',
        title_key: 'sales.notifications.orderCreated.title',
        body_key: 'sales.notifications.orderCreated.body',
        title_variables: { orderNumber: 'ORD-100', secretRef: 'OMIT_TITLE_VAR' },
        body_variables: { customerName: 'Anna', internalToken: 'OMIT_BODY_VAR' },
        title: 'New order ORD-100',
        body: 'Order ORD-100 was placed by Anna.',
        icon: 'shopping-bag',
        severity: 'info',
        status: 'unread',
        action_data: {
          primaryActionId: 'open',
          actions: [
            { id: 'open', label: 'Open order', commandId: 'sales.orders.approve', href: '/backend/orders/1' },
          ],
        },
        action_result: { ok: true, internalDebug: 'OMIT_ACTION_RESULT' },
        action_taken: null,
        source_module: 'sales',
        source_entity_type: 'sales:sales_order',
        source_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        link_href: '/backend/orders/1',
        group_key: 'sales:order:1',
        data: { screen: 'order', rawToken: 'OMIT_DATA_MAP' },
        push_options: {
          sound: 'default',
          badge: 3,
          image: 'https://cdn.example.com/badge.png',
          priority: 'high',
          channelId: 'orders',
          body: 'New order ORD-100',
          apnsSecretHeader: 'OMIT_PASSTHROUGH_PUSH',
        },
        channels: ['in_app', 'push'],
        created_at: '2026-12-10T10:00:00.000Z',
        read_at: null,
        actioned_at: null,
        dismissed_at: null,
        expires_at: null,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      },
      notificationsDataExit.gdprReturn!.entities!['notifications:notification'],
    )

    expect(notificationProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      recipient_user_id: USER_ID,
      type: 'sales.order.created',
      title_key: 'sales.notifications.orderCreated.title',
      body_key: 'sales.notifications.orderCreated.body',
      title: 'New order ORD-100',
      body: 'Order ORD-100 was placed by Anna.',
      icon: 'shopping-bag',
      severity: 'info',
      status: 'unread',
      action_data: { primaryActionId: 'open' },
      action_taken: null,
      source_module: 'sales',
      source_entity_type: 'sales:sales_order',
      source_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      link_href: '/backend/orders/1',
      group_key: 'sales:order:1',
      push_options: {
        sound: 'default',
        badge: 3,
        image: 'https://cdn.example.com/badge.png',
        priority: 'high',
        channelId: 'orders',
        body: 'New order ORD-100',
      },
      channels: ['in_app', 'push'],
      created_at: '2026-12-10T10:00:00.000Z',
      read_at: null,
      actioned_at: null,
      dismissed_at: null,
      expires_at: null,
    })
    expect(notificationProjection.omittedFields).toEqual([
      'action_result',
      'body_variables',
      'data',
      'tenant_id',
      'title_variables',
    ])
    expect(notificationProjection.omittedNestedPaths).toEqual([
      'action_data.actions',
      'push_options.apnsSecretHeader',
    ])
    expect(JSON.stringify(notificationProjection.projected)).not.toContain('OMIT_')
    expect(JSON.stringify(notificationProjection.projected)).not.toContain('sales.orders.approve')
  })

  it('projects notification types, overrides, and user preferences while omitting tenant_id', () => {
    const typeProjection = projectGdprReturnRecord(
      {
        id: 'custom.alert.fired',
        tenant_id: TENANT_ID,
        label_key: 'custom.alert.label',
        description_key: 'custom.alert.desc',
        category: 'custom',
        silent: false,
        non_opt_out: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      notificationsDataExit.gdprReturn!.entities!['notifications:notification_type'],
    )
    expect(typeProjection.projected).toMatchObject({
      id: 'custom.alert.fired',
      label_key: 'custom.alert.label',
      non_opt_out: true,
    })
    expect(typeProjection.omittedFields).toEqual(['tenant_id'])

    const overrideProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        notification_type_id: 'sales.order.created',
        channels: ['in_app'],
        non_opt_out: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      notificationsDataExit.gdprReturn!.entities!['notifications:notification_type_override'],
    )
    expect(overrideProjection.projected).toMatchObject({
      notification_type_id: 'sales.order.created',
      channels: ['in_app'],
      non_opt_out: false,
    })
    expect(overrideProjection.omittedFields).toEqual(['tenant_id'])

    const preferenceProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        tenant_id: TENANT_ID,
        user_id: USER_ID,
        notification_type_id: 'sales.order.created',
        channel: 'push',
        enabled: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      notificationsDataExit.gdprReturn!.entities!['notifications:notification_preference'],
    )
    expect(preferenceProjection.projected).toMatchObject({
      user_id: USER_ID,
      notification_type_id: 'sales.order.created',
      channel: 'push',
      enabled: false,
    })
    expect(preferenceProjection.omittedFields).toEqual(['tenant_id'])
  })
})
