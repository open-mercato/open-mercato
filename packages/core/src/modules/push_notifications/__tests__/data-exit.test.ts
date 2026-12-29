import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import pushDataExit from '../data-exit'
import pushPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const DEVICE_ID = '44444444-4444-4444-8444-444444444444'
const NOTIFICATION_ID = '55555555-5555-4555-8555-555555555555'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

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

function loadPushOrmAndSnapshot() {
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
      entityId: `push_notifications:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('push_notifications data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('push_notifications', pushDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'push_notifications', declaration: pushDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('push_notifications')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'push_notifications:push_notification_delivery': ['token_snapshot'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(pushPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'push_notifications.deliveries',
        subjectKinds: ['auth:user'],
        handler: 'pushNotificationsPrivacyHandler',
        eraseMode: 'delete',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of push_notifications ORM entities and migration snapshot tables with safe columns and nested payload leaves', () => {
    const { entities, snapshotTables } = loadPushOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const declaredEntities = pushDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual(['push_notifications:push_notification_delivery'])

    const [deliveryEntity] = entities
    const physicalColumns = new Set(Object.keys(deliveryEntity.table.columns))

    // Verify direct tenant + nullable organization scoping in migration snapshot.
    expect(deliveryEntity.table.columns.tenant_id?.nullable).toBe(false)
    expect(deliveryEntity.table.columns.organization_id?.nullable).toBe(true)

    for (const denied of pushDataExit.denyFields?.['push_notifications:push_notification_delivery'] ?? []) {
      expect(physicalColumns.has(denied)).toBe(true)
    }

    const policy = declaredEntities['push_notifications:push_notification_delivery']
    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(field).not.toBe('token_snapshot')
      expect(field).not.toBe('last_error')
      expect(field).not.toBe('provider_response')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(deliveryEntity.table.columns[field].type).not.toMatch(/^jsonb?$/)
    }

    expect(Object.keys(policy.allowNestedPaths ?? {})).toEqual(['payload'])
    for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
      expect(physicalColumns.has(column)).toBe(true)
      expect(deliveryEntity.table.columns[column].type).toMatch(/^jsonb?$/)
      expect(paths.length).toBeGreaterThan(0)
      for (const leafPath of paths) {
        expect(leafPath.startsWith('data.')).toBe(false)
        for (const segment of leafPath.split('.')) {
          expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
        }
      }
    }
  })

  it('projects safe delivery metadata and reviewed payload leaves while omitting token_snapshot, provider_response token hashes, last_error, and arbitrary payload maps', () => {
    const projected = projectGdprReturnRecord(
      {
        id: '66666666-6666-4666-8666-666666666661',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        notification_id: NOTIFICATION_ID,
        notification_type_id: 'sales.order.created',
        user_device_id: DEVICE_ID,
        user_id: USER_ID,
        provider: 'expo',
        token_snapshot: 'XYZ98765',
        silent: false,
        status: 'sent',
        attempts: 1,
        last_error: 'Expo HTTP 503 with Authorization Bearer SECRET_EXPO_KEY',
        payload: {
          title: 'Order #1001 received',
          body: 'A new order is ready for review.',
          silent: false,
          data: {
            notificationId: NOTIFICATION_ID,
            type: 'sales.order.created',
            deepLinkSecret: 'OMIT_DYNAMIC_DATA_TOKEN',
          },
          options: {
            sound: 'default',
            badge: 3,
            image: 'https://cdn.example.com/order.png',
            priority: 'high',
            channelId: 'orders',
            body: 'Order #1001',
            vendorOpaqueFlag: 'OMIT_UNKNOWN_OPTION',
          },
          extraOpaqueBlob: { internalKey: 'OMIT_EXTRA_BLOB' },
        },
        provider_response: {
          externalMessageId: 'expo-ticket-001',
          sentTokenGeneration: {
            hash: 'a1b2c3d4e5f6_SHA256_OF_LIVE_PUSH_TOKEN',
            updatedAt: '2026-12-10T09:00:00.000Z',
          },
          rawReceipt: { secretHeader: 'OMIT_PROVIDER_RESPONSE' },
        },
        created_at: '2026-12-10T10:00:00.000Z',
        sent_at: '2026-12-10T10:00:02.000Z',
        next_retry_at: null,
        updated_at: '2026-12-10T10:00:02.000Z',
      },
      pushDataExit.gdprReturn!.entities!['push_notifications:push_notification_delivery'],
    )

    expect(projected.projected).toEqual({
      id: '66666666-6666-4666-8666-666666666661',
      organization_id: ORG_ID,
      notification_id: NOTIFICATION_ID,
      notification_type_id: 'sales.order.created',
      user_device_id: DEVICE_ID,
      user_id: USER_ID,
      provider: 'expo',
      silent: false,
      status: 'sent',
      attempts: 1,
      payload: {
        title: 'Order #1001 received',
        body: 'A new order is ready for review.',
        silent: false,
        options: {
          sound: 'default',
          badge: 3,
          image: 'https://cdn.example.com/order.png',
          priority: 'high',
          channelId: 'orders',
          body: 'Order #1001',
        },
      },
      created_at: '2026-12-10T10:00:00.000Z',
      sent_at: '2026-12-10T10:00:02.000Z',
      next_retry_at: null,
      updated_at: '2026-12-10T10:00:02.000Z',
    })
    expect(projected.omittedFields).toEqual([
      'last_error',
      'provider_response',
      'tenant_id',
      'token_snapshot',
    ])
    expect(projected.omittedNestedPaths).toEqual([
      'payload.data.deepLinkSecret',
      'payload.data.notificationId',
      'payload.data.type',
      'payload.extraOpaqueBlob.internalKey',
      'payload.options.vendorOpaqueFlag',
    ])

    const serialized = JSON.stringify(projected.projected)
    expect(serialized).not.toContain('XYZ98765')
    expect(serialized).not.toContain('SECRET_EXPO_KEY')
    expect(serialized).not.toContain('SHA256_OF_LIVE_PUSH_TOKEN')
    expect(serialized).not.toContain('OMIT_PROVIDER_RESPONSE')
    expect(serialized).not.toContain('OMIT_DYNAMIC_DATA_TOKEN')
    expect(serialized).not.toContain('OMIT_UNKNOWN_OPTION')
    expect(serialized).not.toContain('OMIT_EXTRA_BLOB')
    expect(serialized).not.toContain(TENANT_ID)

    // Fail-closed check: non-object payload string is omitted rather than passed through raw.
    const rawPayload = projectGdprReturnRecord(
      {
        id: '66666666-6666-4666-8666-666666666662',
        tenant_id: TENANT_ID,
        organization_id: null,
        notification_id: null,
        notification_type_id: 'push_notifications.custom_silent',
        user_device_id: DEVICE_ID,
        user_id: USER_ID,
        provider: 'fcm',
        token_snapshot: '12345678',
        silent: true,
        status: 'pending',
        attempts: 0,
        last_error: null,
        payload: '{"rawUnparsed":"OMIT_RAW_STRING_PAYLOAD"}',
        provider_response: null,
        created_at: '2026-12-10T10:00:00.000Z',
        sent_at: null,
        next_retry_at: null,
        updated_at: '2026-12-10T10:00:00.000Z',
      },
      pushDataExit.gdprReturn!.entities!['push_notifications:push_notification_delivery'],
    )
    expect(rawPayload.omittedFields).toEqual([
      'last_error',
      'payload',
      'provider_response',
      'tenant_id',
      'token_snapshot',
    ])
    expect(JSON.stringify(rawPayload.projected)).not.toContain('OMIT_RAW_STRING_PAYLOAD')
  })
})
