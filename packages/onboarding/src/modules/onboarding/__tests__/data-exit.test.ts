import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import onboardingDataExit from '../data-exit'
import onboardingEncryptionMaps from '../encryption'
import onboardingPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const REQUEST_ID = '44444444-4444-4444-8444-444444444444'
const TERMS_DOC_ID = '55555555-5555-4555-8555-555555555555'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/
const REVIEWED_NON_SECRET_HASH_COLUMNS = new Set(['terms_document_content_hash'])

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

function loadOnboardingOrmAndSnapshot() {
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
      entityId: `onboarding:${toSnake(className)}`,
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

describe('onboarding data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and encryption intact', () => {
    const validated = validateDataExitDeclaration('onboarding', onboardingDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'onboarding', declaration: onboardingDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('onboarding')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toEqual({
      'onboarding:onboarding_existing_account_notice': {
        reason: expect.stringMatching(/no tenant_id/i),
      },
    })
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'onboarding:onboarding_request': ['email_hash', 'token_hash', 'password_hash', 'marketing_label_hash'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure and system-scoped encryption declarations unchanged.
    expect(onboardingPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'onboarding.requests',
        subjectKinds: ['auth:user'],
        identifierKinds: ['user_id', 'email'],
        tables: ['onboarding_requests'],
        handler: 'onboardingPrivacyHandler',
        eraseMode: 'delete',
        erasePhase: 'dependant',
        eraseOrder: 60,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
      expect.objectContaining({
        id: 'onboarding.existing_account_notices',
        subjectKinds: ['auth:user'],
        identifierKinds: ['email'],
        tables: ['onboarding_existing_account_notices'],
        handler: 'onboardingPrivacyHandler',
        eraseMode: 'delete',
        erasePhase: 'dependant',
        eraseOrder: 60,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['erase'],
      }),
    ])
    expect(onboardingEncryptionMaps).toEqual([
      {
        entityId: 'onboarding:onboarding_request',
        keyScope: 'system',
        fields: [
          { field: 'email', hashField: 'email_hash' },
          { field: 'first_name' },
          { field: 'last_name' },
          { field: 'organization_name' },
          { field: 'password_hash' },
        ],
      },
    ])
  })

  it('covers 100% of onboarding ORM entities and snapshot tables with valid scoping, safe columns, and detects missing owned sources', () => {
    const { entities, snapshotTables } = loadOnboardingOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    expect(findMissingOwnedEntitySources(entities, onboardingDataExit)).toEqual([])
    // Positive control: omitting owned entity policies/exclusions must be detected.
    expect(findMissingOwnedEntitySources(entities, { gdprReturn: { entities: {} } })).toEqual([
      'onboarding:onboarding_request',
      'onboarding:onboarding_existing_account_notice',
    ])

    // Foreign-module declarations and external object prefixes must fail contract validation.
    expect(() =>
      validateDataExitDeclaration('onboarding', {
        gdprReturn: { entities: { 'auth:user': { allowFields: ['id'] } } },
      }),
    ).toThrow(/owned by another module/)
    expect(() =>
      validateDataExitDeclaration('onboarding', {
        gdprReturn: {
          externalObjects: [
            { id: 'attachments.files', kind: 'attachment', enumerate: async () => [] },
          ],
        },
      }),
    ).toThrow(/must be prefixed with its module id/)

    const declaredEntities = onboardingDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual(['onboarding:onboarding_request'])

    const entry = entities.find((item) => item.entityId === 'onboarding:onboarding_request')!
    const noticeEntry = entities.find(
      (item) => item.entityId === 'onboarding:onboarding_existing_account_notice',
    )!
    expect(Object.keys(noticeEntry.table.columns)).not.toContain('tenant_id')
    expect(Object.keys(noticeEntry.table.columns)).not.toContain('organization_id')
    const physicalColumns = new Set(Object.keys(entry.table.columns))
    // Pre-provisioning rows carry tenant_id IS NULL and are never selected by tenant_id = ?;
    // org-scoped runs stay isolated to organization_id = ? because includeTenantSharedRowsInOrgScope is unset.
    expect(physicalColumns.has('tenant_id')).toBe(true)
    expect(entry.table.columns.tenant_id.nullable).toBe(true)
    expect(physicalColumns.has('organization_id')).toBe(true)
    expect(entry.table.columns.organization_id.nullable).toBe(true)

    for (const denied of onboardingDataExit.denyFields?.[entry.entityId] ?? []) {
      expect(physicalColumns.has(denied)).toBe(true)
    }

    const policy = declaredEntities[entry.entityId]
    expect(policy.allowNestedPaths).toBeUndefined()
    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(field).not.toBe('email_hash')
      expect(field).not.toBe('token_hash')
      expect(field).not.toBe('password_hash')
      if (!REVIEWED_NON_SECRET_HASH_COLUMNS.has(field)) {
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      }
      expect(entry.table.columns[field].type).not.toBe('bytea')
      expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
    }

    // Every physical column is accounted for: 24 allowlisted + 5 explicitly omitted.
    expect(policy.allowFields.length).toBe(24)
    expect(physicalColumns.size).toBe(29)
  })

  it('projects safe onboarding_request fields and legal terms snapshot while omitting password_hash, token_hash, email_hash, and tenant_id', () => {
    const result = projectGdprReturnRecord(
      {
        id: REQUEST_ID,
        email: 'founder@acme.example',
        email_hash: 'hmac:OMIT_EMAIL_LOOKUP_HASH',
        token_hash: 'sha256:OMIT_SIGNUP_TOKEN_HASH',
        status: 'completed',
        first_name: 'Ada',
        last_name: 'Lovelace',
        organization_name: 'Acme Labs',
        locale: 'en',
        terms_accepted: true,
        marketing_consent: false,
        terms_document_id: TERMS_DOC_ID,
        terms_document_version: 3,
        terms_document_content_hash: 'sha256:terms-v3-content-digest',
        password_hash: '$2b$12$OMIT_PASSWORD_HASH',
        processing_started_at: '2026-12-01T09:59:00.000Z',
        expires_at: '2026-12-02T09:55:00.000Z',
        completed_at: '2026-12-01T10:00:00.000Z',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        last_email_sent_at: '2026-12-01T09:55:05.000Z',
        preparation_started_at: '2026-12-01T10:00:01.000Z',
        preparation_completed_at: '2026-12-01T10:00:45.000Z',
        ready_email_sent_at: '2026-12-01T10:00:46.000Z',
        created_at: '2026-12-01T09:55:00.000Z',
        updated_at: '2026-12-01T10:00:46.000Z',
        deleted_at: null,
        unreviewed_extra: 'OMIT_EXTRA',
      },
      onboardingDataExit.gdprReturn!.entities!['onboarding:onboarding_request'],
    )

    expect(result.projected).toEqual({
      id: REQUEST_ID,
      email: 'founder@acme.example',
      status: 'completed',
      first_name: 'Ada',
      last_name: 'Lovelace',
      organization_name: 'Acme Labs',
      locale: 'en',
      terms_accepted: true,
      marketing_consent: false,
      terms_document_id: TERMS_DOC_ID,
      terms_document_version: 3,
      terms_document_content_hash: 'sha256:terms-v3-content-digest',
      processing_started_at: '2026-12-01T09:59:00.000Z',
      expires_at: '2026-12-02T09:55:00.000Z',
      completed_at: '2026-12-01T10:00:00.000Z',
      organization_id: ORG_ID,
      user_id: USER_ID,
      last_email_sent_at: '2026-12-01T09:55:05.000Z',
      preparation_started_at: '2026-12-01T10:00:01.000Z',
      preparation_completed_at: '2026-12-01T10:00:45.000Z',
      ready_email_sent_at: '2026-12-01T10:00:46.000Z',
      created_at: '2026-12-01T09:55:00.000Z',
      updated_at: '2026-12-01T10:00:46.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual([
      'email_hash',
      'password_hash',
      'tenant_id',
      'token_hash',
      'unreviewed_extra',
    ])

    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('OMIT_EMAIL_LOOKUP_HASH')
    expect(serialized).not.toContain('OMIT_SIGNUP_TOKEN_HASH')
    expect(serialized).not.toContain('OMIT_PASSWORD_HASH')
    expect(serialized).not.toContain('OMIT_EXTRA')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('decrypts system-scoped safe onboarding fields in plain mode while omitting password_hash, email_hash, and token_hash in both encrypted and decrypted states', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const systemKey = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async () => []),
      }
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: async (keyId) => ({ tenantId: keyId, key: systemKey, fetchedAt: Date.now() }),
        createTenantDek: async (keyId) => ({ tenantId: keyId, key: systemKey, fetchedAt: Date.now() }),
      }
      const encryption = new TenantDataEncryptionService(em as never, {
        kms,
        isolatedKeyCache: true,
        defaultEncryptionMaps: onboardingEncryptionMaps,
      })

      const encrypted = await encryption.encryptEntityPayload(
        'onboarding:onboarding_request',
        {
          id: REQUEST_ID,
          email: 'ada@acme.example',
          token_hash: 'sha256:SECRET_VERIFY_TOKEN_HASH',
          status: 'processing',
          first_name: 'Ada',
          last_name: 'Lovelace',
          organization_name: 'Acme Labs',
          terms_accepted: true,
          password_hash: '$2b$12$SECRET_BCRYPT_PASSWORD_HASH',
          expires_at: '2026-12-02T10:00:00.000Z',
          tenant_id: TENANT_ID,
          organization_id: ORG_ID,
          user_id: USER_ID,
          created_at: '2026-12-01T10:00:00.000Z',
        },
        TENANT_ID,
        ORG_ID,
      )

      expect(isEncryptedPayloadShape(encrypted.email)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.first_name)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.last_name)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.organization_name)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.password_hash)).toBe(true)
      expect(typeof encrypted.email_hash).toBe('string')

      const policy = onboardingDataExit.gdprReturn!.entities!['onboarding:onboarding_request']

      // Even before decryption, secret/hash fields are omitted.
      const projectedCiphertext = projectGdprReturnRecord(encrypted, policy)
      expect(projectedCiphertext.omittedFields).toEqual([
        'email_hash',
        'password_hash',
        'tenant_id',
        'token_hash',
      ])
      expect(JSON.stringify(projectedCiphertext.projected)).not.toContain('SECRET_VERIFY_TOKEN_HASH')
      expect(JSON.stringify(projectedCiphertext.projected)).not.toContain('SECRET_BCRYPT_PASSWORD_HASH')

      // After plain-mode decryption, safe identity fields project in plaintext while credentials stay omitted.
      const decrypted = await encryption.decryptEntityPayload(
        'onboarding:onboarding_request',
        encrypted,
        TENANT_ID,
        ORG_ID,
      )
      const projectedPlain = projectGdprReturnRecord(decrypted, policy)
      expect(projectedPlain.projected).toMatchObject({
        id: REQUEST_ID,
        email: 'ada@acme.example',
        first_name: 'Ada',
        last_name: 'Lovelace',
        organization_name: 'Acme Labs',
        organization_id: ORG_ID,
        user_id: USER_ID,
      })
      expect(projectedPlain.omittedFields).toEqual([
        'email_hash',
        'password_hash',
        'tenant_id',
        'token_hash',
      ])
      expect(JSON.stringify(projectedPlain.projected)).not.toContain('SECRET_VERIFY_TOKEN_HASH')
      expect(JSON.stringify(projectedPlain.projected)).not.toContain('SECRET_BCRYPT_PASSWORD_HASH')
      expect(Object.values(projectedPlain.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })
})
