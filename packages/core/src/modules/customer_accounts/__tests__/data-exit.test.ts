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
import customerAccountsDataExit from '../data-exit'
import customerAccountsEncryptionMaps from '../encryption'
import customerAccountsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'features_json',
  'role_ids_json',
])

const EXCLUDED_PROVIDER_OR_TELEMETRY_COLUMNS = new Set([
  'provider',
  'last_dns_check_at',
  'dns_failure_reason',
  'tls_failure_reason',
  'tls_retry_count',
])

const EXPECTED_EXCLUDED_ENTITIES = [
  'customer_accounts:customer_user_email_verification',
  'customer_accounts:customer_user_password_reset',
  'customer_accounts:customer_user_session',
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

function loadCustomerAccountsOrmAndSnapshot() {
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
      entityId: `customer_accounts:${toSnake(className)}`,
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
      return customerAccountsEncryptionMaps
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

describe('customer_accounts data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit and erasure registration', () => {
    const validated = validateDataExitDeclaration('customer_accounts', customerAccountsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'customer_accounts', declaration: customerAccountsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('customer_accounts')

    // Preserve standard table-json Data Exit behavior: no strategies, no tenant-shared opt-in,
    // and exclude only already-denied portal session/token tables.
    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(validated.denyFields).toEqual({
      'customer_accounts:customer_user': ['email_hash', 'password_hash'],
      'customer_accounts:customer_user_invitation': ['email_hash', 'token'],
    })

    // Preserve existing privacy/erasure registration unchanged.
    expect(customerAccountsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'customer_accounts.users',
        subjectKinds: ['customer_accounts:user'],
        handler: 'customerAccountsPrivacyHandler',
        eraseMode: 'anonymize',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of customer_accounts ORM entities and migration snapshot tables with disjoint policies and safe columns', () => {
    const { entities, snapshotTables } = loadCustomerAccountsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(10)

    const declaredEntities = customerAccountsDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = customerAccountsDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    const overlap = declaredIds.filter((id) => id in excludedEntities)
    expect(overlap).toEqual([])

    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = [...declaredIds, ...excludedIds].sort()
    expect(coveredIds).toEqual(expectedIds)

    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of customerAccountsEncryptionMaps) {
      const hashes = new Set(
        map.fields.flatMap((field) => (field.hashField ? [field.hashField] : [])),
      )
      hashFieldsByEntity.set(map.entityId, hashes)
    }

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const denied of customerAccountsDataExit.denyFields?.[entry.entityId] ?? []) {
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
        expect(entityHashes.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(EXCLUDED_PROVIDER_OR_TELEMETRY_COLUMNS.has(field)).toBe(false)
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

  it('projects decrypted customer_user and customer_user_invitation fields while omitting credentials, tokens, hashes, and tenant_id', async () => {
    const encryption = createEncryptionService()

    const encryptedUser = await encryption.encryptEntityPayload(
      'customer_accounts:customer_user',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        email: 'portal.buyer@example.com',
        password_hash: '$argon2id$v=19$m=65536,t=3,p=4$PORTAL_SECRET_HASH',
        display_name: 'Marek Buyer',
        email_verified_at: '2026-12-01T11:00:00.000Z',
        failed_login_attempts: 1,
        locked_until: null,
        last_login_at: '2026-12-12T08:00:00.000Z',
        sessions_revoked_at: null,
        person_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        customer_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        is_active: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-12T08:00:00.000Z',
        deleted_at: null,
        anonymized_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedUser.email)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedUser.display_name)).toBe(true)
    expect(typeof encryptedUser.email_hash).toBe('string')

    const decryptedUser = await encryption.decryptEntityPayload(
      'customer_accounts:customer_user',
      encryptedUser,
      TENANT_ID,
      ORG_ID,
    )
    const userProjected = projectGdprReturnRecord(
      decryptedUser,
      customerAccountsDataExit.gdprReturn!.entities!['customer_accounts:customer_user'],
    )
    expect(userProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      email: 'portal.buyer@example.com',
      display_name: 'Marek Buyer',
      email_verified_at: '2026-12-01T11:00:00.000Z',
      failed_login_attempts: 1,
      locked_until: null,
      last_login_at: '2026-12-12T08:00:00.000Z',
      sessions_revoked_at: null,
      person_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      customer_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      is_active: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-12T08:00:00.000Z',
      deleted_at: null,
      anonymized_at: null,
    })
    expect(userProjected.omittedFields).toEqual(['email_hash', 'password_hash', 'tenant_id'])
    const serializedUser = JSON.stringify(userProjected.projected)
    expect(serializedUser).not.toContain('PORTAL_SECRET_HASH')
    expect(serializedUser).not.toContain(String(encryptedUser.email_hash))
    expect(serializedUser).not.toContain(TENANT_ID)

    const encryptedInvitation = await encryption.encryptEntityPayload(
      'customer_accounts:customer_user_invitation',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        email: 'invited.buyer@example.com',
        token: 'INVITATION_BEARER_TOKEN_HASH_SECRET',
        customer_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        person_entity_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        role_ids_json: ['cccccccc-cccc-4ccc-8ccc-ccccccccccc1'],
        invited_by_user_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        invited_by_customer_user_id: null,
        display_name: 'Zofia Invited',
        expires_at: '2026-12-20T10:00:00.000Z',
        accepted_at: null,
        cancelled_at: null,
        created_at: '2026-12-12T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedInvitation.email)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedInvitation.display_name)).toBe(true)
    expect(typeof encryptedInvitation.email_hash).toBe('string')

    const decryptedInvitation = await encryption.decryptEntityPayload(
      'customer_accounts:customer_user_invitation',
      encryptedInvitation,
      TENANT_ID,
      ORG_ID,
    )
    const invitationProjected = projectGdprReturnRecord(
      decryptedInvitation,
      customerAccountsDataExit.gdprReturn!.entities!['customer_accounts:customer_user_invitation'],
    )
    expect(invitationProjected.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      organization_id: ORG_ID,
      email: 'invited.buyer@example.com',
      display_name: 'Zofia Invited',
      role_ids_json: ['cccccccc-cccc-4ccc-8ccc-ccccccccccc1'],
      invited_by_user_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    })
    expect(invitationProjected.omittedFields).toEqual(['email_hash', 'tenant_id', 'token'])
    const serializedInvitation = JSON.stringify(invitationProjected.projected)
    expect(serializedInvitation).not.toContain('INVITATION_BEARER_TOKEN_HASH_SECRET')
    expect(serializedInvitation).not.toContain(String(encryptedInvitation.email_hash))
    expect(serializedInvitation).not.toContain(TENANT_ID)
  })

  it('projects portal RBAC entities and domain mappings while omitting provider internals, probe diagnostics, and tenant_id', () => {
    const roleAclProjected = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        role_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        tenant_id: TENANT_ID,
        features_json: ['portal.orders.view', 'portal.account.manage'],
        is_portal_admin: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { hidden: 'OMIT_EXTRA_PORTAL_ACL' },
      },
      customerAccountsDataExit.gdprReturn!.entities!['customer_accounts:customer_role_acl'],
    )
    expect(roleAclProjected.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      role_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      features_json: ['portal.orders.view', 'portal.account.manage'],
      is_portal_admin: false,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(roleAclProjected.omittedFields).toEqual(['extra_opaque', 'tenant_id'])

    const domainProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        hostname: 'portal.acme.example',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        replaces_domain_id: null,
        provider: 'traefik',
        status: 'active',
        verified_at: '2026-12-05T10:00:00.000Z',
        last_dns_check_at: '2026-12-05T09:55:00.000Z',
        dns_failure_reason: 'INTERNAL_DNS_PROBE_DETAIL',
        tls_failure_reason: 'INTERNAL_TLS_INGRESS_DETAIL',
        tls_retry_count: 2,
        created_at: '2026-12-05T09:00:00.000Z',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
      customerAccountsDataExit.gdprReturn!.entities!['customer_accounts:domain_mapping'],
    )
    expect(domainProjected.projected).toEqual({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      organization_id: ORG_ID,
      hostname: 'portal.acme.example',
      replaces_domain_id: null,
      status: 'active',
      verified_at: '2026-12-05T10:00:00.000Z',
      created_at: '2026-12-05T09:00:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    })
    expect(domainProjected.omittedFields).toEqual([
      'dns_failure_reason',
      'last_dns_check_at',
      'provider',
      'tenant_id',
      'tls_failure_reason',
      'tls_retry_count',
    ])
    const serializedDomain = JSON.stringify(domainProjected.projected)
    expect(serializedDomain).not.toContain('traefik')
    expect(serializedDomain).not.toContain('INTERNAL_DNS_PROBE_DETAIL')
    expect(serializedDomain).not.toContain('INTERNAL_TLS_INGRESS_DETAIL')
    expect(serializedDomain).not.toContain(TENANT_ID)

    // Parent-scoped join table projects cleanly and omits unreviewed extras.
    const userRoleProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
        user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        role_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        created_at: '2026-12-01T10:00:00.000Z',
        deleted_at: null,
        extra_unreviewed: 'OMIT_ME',
      },
      customerAccountsDataExit.gdprReturn!.entities!['customer_accounts:customer_user_role'],
    )
    expect(userRoleProjected.projected).toEqual({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
      user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      role_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      created_at: '2026-12-01T10:00:00.000Z',
      deleted_at: null,
    })
    expect(userRoleProjected.omittedFields).toEqual(['extra_unreviewed'])
  })
})
