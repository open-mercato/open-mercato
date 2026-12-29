import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import devicesDataExit from '../data-exit'
import devicesEncryptionMaps from '../encryption'
import devicesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_NON_SECRET_TIMESTAMP_COLUMNS = new Set([
  'push_token_updated_at',
])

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

function loadDevicesOrmAndSnapshot() {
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
      entityId: `devices:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return devicesEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms })
}

describe('devices data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('devices', devicesDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'devices', declaration: devicesDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('devices')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'devices:user_device': ['push_token'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(devicesPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'devices.user_devices',
        subjectKinds: ['auth:user'],
        handler: 'devicesPrivacyHandler',
        eraseMode: 'delete',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of devices ORM entities and migration snapshot tables with scoped columns and safe projections', () => {
    const { entities, snapshotTables } = loadDevicesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const declaredEntities = devicesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual(['devices:user_device'])

    const [deviceEntity] = entities
    const physicalColumns = new Set(Object.keys(deviceEntity.table.columns))

    // Verify direct tenant + nullable organization scoping in migration snapshot.
    expect(deviceEntity.table.columns.tenant_id).toBeDefined()
    expect(deviceEntity.table.columns.tenant_id.nullable).toBe(false)
    expect(deviceEntity.table.columns.organization_id).toBeDefined()
    expect(deviceEntity.table.columns.organization_id.nullable).toBe(true)

    for (const denied of devicesDataExit.denyFields?.['devices:user_device'] ?? []) {
      expect(physicalColumns.has(denied)).toBe(true)
    }

    const policy = declaredEntities['devices:user_device']
    expect(policy.allowNestedPaths).toBeUndefined()

    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(field).not.toBe('push_token')
      expect(deviceEntity.table.columns[field].type).not.toMatch(/^jsonb?$/)
      if (SECRET_COLUMN_PATTERN.test(field)) {
        expect(ALLOWED_NON_SECRET_TIMESTAMP_COLUMNS.has(field)).toBe(true)
      }
    }
  })

  it('projects safe device metadata while omitting encrypted/decrypted push_token, tenant_id, and unreviewed fields', async () => {
    const encryption = createEncryptionService()

    const encryptedDevice = await encryption.encryptEntityPayload(
      'devices:user_device',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        device_id: 'ios-device-001',
        platform: 'ios',
        client_app_version: '2.4.1',
        os_version: '18.2',
        locale: 'en-US',
        push_token: 'SECRET_APNS_DEVICE_TOKEN_ABCDEF1234567890',
        push_provider: 'apns',
        push_token_updated_at: '2026-12-10T09:30:00.000Z',
        last_seen_at: '2026-12-12T15:00:00.000Z',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-12T15:00:00.000Z',
        deleted_at: null,
        extra_opaque: { debugSecret: 'OMIT_EXTRA' },
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedDevice.push_token)).toBe(true)

    const decryptedDevice = await encryption.decryptEntityPayload(
      'devices:user_device',
      encryptedDevice,
      TENANT_ID,
      ORG_ID,
    )
    expect(decryptedDevice.push_token).toBe('SECRET_APNS_DEVICE_TOKEN_ABCDEF1234567890')

    const result = projectGdprReturnRecord(
      decryptedDevice,
      devicesDataExit.gdprReturn!.entities!['devices:user_device'],
    )
    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      user_id: USER_ID,
      device_id: 'ios-device-001',
      platform: 'ios',
      client_app_version: '2.4.1',
      os_version: '18.2',
      locale: 'en-US',
      push_provider: 'apns',
      push_token_updated_at: '2026-12-10T09:30:00.000Z',
      last_seen_at: '2026-12-12T15:00:00.000Z',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-12T15:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['extra_opaque', 'push_token', 'tenant_id'])
    expect(result.omittedNestedPaths).toEqual([])

    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('SECRET_APNS_DEVICE_TOKEN')
    expect(serialized).not.toContain(String(encryptedDevice.push_token))
    expect(serialized).not.toContain(TENANT_ID)
    expect(serialized).not.toContain('OMIT_EXTRA')

    // Tenant-shared (organization_id = null) rows project cleanly in tenant scope.
    const tenantShared = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: null,
        user_id: USER_ID,
        device_id: 'web-device-002',
        platform: 'web',
        client_app_version: null,
        os_version: null,
        locale: null,
        push_token: null,
        push_provider: null,
        push_token_updated_at: null,
        last_seen_at: '2026-12-12T15:00:00.000Z',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-12T15:00:00.000Z',
        deleted_at: null,
      },
      devicesDataExit.gdprReturn!.entities!['devices:user_device'],
    )
    expect(tenantShared.projected.organization_id).toBeNull()
    expect(tenantShared.omittedFields).toEqual(['push_token', 'tenant_id'])
  })
})
