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
import authDataExit from '../data-exit'
import authEncryptionMaps from '../encryption'
import authPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'features_json',
  'organizations_json',
])

const ALLOWED_NON_SECRET_HASH_COLUMNS = new Set([
  'document_content_hash',
])

const EXPECTED_EXCLUDED_ENTITIES = [
  'auth:app_initialization',
  'auth:consent_subject',
  'auth:email_change_request',
  'auth:login_token',
  'auth:password_reset',
  'auth:session',
]

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadAuthOrmAndSnapshot() {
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
      entityId: `auth:${toSnake(className)}`,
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
      return authEncryptionMaps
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

describe('auth data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit and erasure registration', () => {
    const validated = validateDataExitDeclaration('auth', authDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'auth', declaration: authDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('auth')

    // Preserve standard table-json Data Exit behavior: no strategies, no tenant-shared opt-in,
    // and exclude only already-denied credential/salt/global tables.
    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(validated.denyFields).toEqual({
      'auth:user': ['email_hash', 'password_hash'],
      'auth:consent_event': ['label_hash'],
    })

    // Preserve existing privacy/erasure registration unchanged.
    expect(authPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'auth.users',
        subjectKinds: ['auth:user'],
        handler: 'authPrivacyHandler',
        eraseMode: 'delete',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of auth ORM entities and migration snapshot tables with disjoint policies and safe columns', () => {
    const { entities, snapshotTables } = loadAuthOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(16)

    const declaredEntities = authDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = authDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    // No entity may be both projected and excluded.
    const overlap = declaredIds.filter((id) => id in excludedEntities)
    expect(overlap).toEqual([])

    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = [...declaredIds, ...excludedIds].sort()
    expect(coveredIds).toEqual(expectedIds)

    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of authEncryptionMaps) {
      const hashes = new Set(
        map.fields.flatMap((field) => (field.hashField ? [field.hashField] : [])),
      )
      hashFieldsByEntity.set(map.entityId, hashes)
    }

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const denied of authDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }

      if (entry.entityId in excludedEntities) {
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const entityHashes = hashFieldsByEntity.get(entry.entityId) ?? new Set<string>()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('integrity_hash')
        expect(field).not.toBe('idempotency_key')
        expect(entityHashes.has(field)).toBe(false)
        if (SECRET_COLUMN_PATTERN.test(field)) {
          expect(ALLOWED_NON_SECRET_HASH_COLUMNS.has(field)).toBe(true)
        }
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
  })

  it('projects decrypted auth:user fields while omitting password_hash, email_hash, and tenant_id', async () => {
    const encryption = createEncryptionService()

    const encryptedUser = await encryption.encryptEntityPayload(
      'auth:user',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        email: 'anna.staff@example.com',
        name: 'Anna Staff',
        password_hash: '$argon2id$v=19$m=65536,t=3,p=4$SECRET_PASSWORD_HASH',
        is_confirmed: true,
        kind: 'human',
        last_login_at: '2026-12-10T09:00:00.000Z',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-10T09:00:00.000Z',
        deleted_at: null,
        anonymized_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedUser.email)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedUser.name)).toBe(true)
    expect(typeof encryptedUser.email_hash).toBe('string')

    const decryptedUser = await encryption.decryptEntityPayload(
      'auth:user',
      encryptedUser,
      TENANT_ID,
      ORG_ID,
    )
    const userProjected = projectGdprReturnRecord(
      decryptedUser,
      authDataExit.gdprReturn!.entities!['auth:user'],
    )

    expect(userProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      email: 'anna.staff@example.com',
      name: 'Anna Staff',
      is_confirmed: true,
      kind: 'human',
      last_login_at: '2026-12-10T09:00:00.000Z',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-10T09:00:00.000Z',
      deleted_at: null,
      anonymized_at: null,
    })
    expect(userProjected.omittedFields).toEqual(['email_hash', 'password_hash', 'tenant_id'])

    const serialized = JSON.stringify(userProjected.projected)
    expect(serialized).not.toContain('SECRET_PASSWORD_HASH')
    expect(serialized).not.toContain(String(encryptedUser.email_hash))
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects decrypted consent projections and events while omitting integrity_hash, idempotency_key, and tenant_id', async () => {
    const encryption = createEncryptionService()

    const encryptedConsent = await encryption.encryptEntityPayload(
      'auth:user_consent',
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        consent_type: 'privacy_policy',
        is_granted: true,
        granted_at: '2026-12-02T12:00:00.000Z',
        withdrawn_at: null,
        source: 'onboarding_banner',
        ip_address: '198.51.100.42',
        document_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        document_kind: 'privacy_policy',
        document_version: 2,
        document_content_hash: 'sha256:0123456789abcdef',
        integrity_hash: 'v2:INTERNAL_CONSENT_HMAC_SEAL',
        created_at: '2026-12-02T12:00:00.000Z',
        updated_at: '2026-12-02T12:00:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedConsent.ip_address)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedConsent.source)).toBe(true)

    const decryptedConsent = await encryption.decryptEntityPayload(
      'auth:user_consent',
      encryptedConsent,
      TENANT_ID,
      ORG_ID,
    )
    const consentProjected = projectGdprReturnRecord(
      decryptedConsent,
      authDataExit.gdprReturn!.entities!['auth:user_consent'],
    )
    expect(consentProjected.projected).toMatchObject({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      consent_type: 'privacy_policy',
      is_granted: true,
      source: 'onboarding_banner',
      ip_address: '198.51.100.42',
      document_kind: 'privacy_policy',
      document_version: 2,
      document_content_hash: 'sha256:0123456789abcdef',
    })
    expect(consentProjected.omittedFields).toEqual(['integrity_hash', 'tenant_id'])
    expect(JSON.stringify(consentProjected.projected)).not.toContain('INTERNAL_CONSENT_HMAC_SEAL')

    const encryptedEvent = await encryption.encryptEntityPayload(
      'auth:consent_event',
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        subject_ref: 'pseudonymous-subject-ref-hex',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        consent_type: 'privacy_policy',
        action: 'granted',
        occurred_at: '2026-12-02T12:00:00.000Z',
        source: 'onboarding_banner',
        ip_address: '198.51.100.42',
        document_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        document_kind: 'privacy_policy',
        document_version: 2,
        document_content_hash: 'sha256:0123456789abcdef',
        idempotency_key: 'INTERNAL_CONSENT_IDEMPOTENCY_KEY',
        integrity_hash: 'cev1:INTERNAL_EVENT_HMAC_SEAL',
        anonymized_at: null,
        created_at: '2026-12-02T12:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedEvent.ip_address)).toBe(true)

    const decryptedEvent = await encryption.decryptEntityPayload(
      'auth:consent_event',
      encryptedEvent,
      TENANT_ID,
      ORG_ID,
    )
    const eventProjected = projectGdprReturnRecord(
      decryptedEvent,
      authDataExit.gdprReturn!.entities!['auth:consent_event'],
    )
    expect(eventProjected.projected).toMatchObject({
      subject_ref: 'pseudonymous-subject-ref-hex',
      organization_id: ORG_ID,
      consent_type: 'privacy_policy',
      action: 'granted',
      ip_address: '198.51.100.42',
      document_content_hash: 'sha256:0123456789abcdef',
    })
    expect(eventProjected.omittedFields).toEqual(['idempotency_key', 'integrity_hash', 'tenant_id'])
    const serializedEvent = JSON.stringify(eventProjected.projected)
    expect(serializedEvent).not.toContain('INTERNAL_CONSENT_IDEMPOTENCY_KEY')
    expect(serializedEvent).not.toContain('INTERNAL_EVENT_HMAC_SEAL')
    expect(serializedEvent).not.toContain(TENANT_ID)
  })

  it('projects RBAC entities and sidebar fixed leaf paths while omitting opaque maps, unreviewed leaves, and tenant_id', () => {
    const roleAclProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        role_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        tenant_id: TENANT_ID,
        features_json: ['customers.view', 'sales.orders.*'],
        is_super_admin: false,
        organizations_json: [ORG_ID],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_unreviewed: 'OMIT_EXTRA_ACL',
      },
      authDataExit.gdprReturn!.entities!['auth:role_acl'],
    )
    expect(roleAclProjected.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      role_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      features_json: ['customers.view', 'sales.orders.*'],
      is_super_admin: false,
      organizations_json: [ORG_ID],
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(roleAclProjected.omittedFields).toEqual(['extra_unreviewed', 'tenant_id'])

    const sidebarPrefProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
        user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        locale: 'en',
        settings_json: {
          version: 2,
          groupOrder: ['customers', 'sales'],
          hiddenItems: ['directory.tenants'],
          groupLabels: { customers: 'Custom CRM Label' },
          itemLabels: { 'customers.people': 'People' },
          itemOrder: { customers: ['people', 'companies'] },
          unreviewedDebugBlob: { secret: 'OMIT_SIDEBAR_SECRET' },
        },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      authDataExit.gdprReturn!.entities!['auth:user_sidebar_preference'],
    )
    expect(sidebarPrefProjected.projected).toMatchObject({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
      user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      locale: 'en',
      settings_json: {
        version: 2,
        groupOrder: ['customers', 'sales'],
        hiddenItems: ['directory.tenants'],
      },
    })
    expect(sidebarPrefProjected.omittedFields).toEqual(['tenant_id'])
    expect(sidebarPrefProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining([
        'settings_json.groupLabels.customers',
        'settings_json.itemLabels.customers.people',
        'settings_json.itemOrder.customers',
        'settings_json.unreviewedDebugBlob.secret',
      ]),
    )
    const serializedSidebar = JSON.stringify(sidebarPrefProjected.projected)
    expect(serializedSidebar).not.toContain('Custom CRM Label')
    expect(serializedSidebar).not.toContain('OMIT_SIDEBAR_SECRET')

    // Fail-closed check: non-object settings_json is omitted rather than passed through raw.
    const rawStringSidebar = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
        user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        organization_id: ORG_ID,
        locale: 'en',
        name: 'Compact',
        is_active: true,
        settings_json: '{"unparsed":"OMIT_RAW_JSON"}',
        created_at: '2026-12-01T10:00:00.000Z',
      },
      authDataExit.gdprReturn!.entities!['auth:sidebar_variant'],
    )
    expect(rawStringSidebar.omittedFields).toEqual(['settings_json'])
    expect(JSON.stringify(rawStringSidebar.projected)).not.toContain('OMIT_RAW_JSON')

    // Parent-scoped join table without tenant_id / organization_id projects cleanly.
    const userRoleProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
        user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        role_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        created_at: '2026-12-01T10:00:00.000Z',
        deleted_at: null,
        extra_field: 'OMIT_ME',
      },
      authDataExit.gdprReturn!.entities!['auth:user_role'],
    )
    expect(userRoleProjected.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
      user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      role_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      created_at: '2026-12-01T10:00:00.000Z',
      deleted_at: null,
    })
    expect(userRoleProjected.omittedFields).toEqual(['extra_field'])
  })
})
