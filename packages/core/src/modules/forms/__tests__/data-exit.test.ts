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
import formsDataExit from '../data-exit'
import formsEncryptionMaps from '../encryption'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/

// Non-secret content fingerprint explicitly allowed in Data Exit's secretsDenylist.ts.
const ALLOWED_SECRET_LIKE_COLUMNS = new Set(['schema_hash'])
// Primitive string[] JSONB column validated by form-version-compiler.ts.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['roles'])
// Credential table policy-exempt via Data Exit's DENIED_TABLES (KMS-wrapped DEKs).
const POLICY_EXEMPT_CREDENTIAL_ENTITIES = new Set(['forms:forms_encryption_key'])
// Child tables scoped via EXPLICIT_PARENT_RULES -> forms_form_submission(id).
const PARENT_SCOPED_SUBMISSION_TABLES = new Set([
  'forms_form_access_audit',
  'forms_form_attachment',
  'forms_form_submission_actor',
  'forms_form_submission_revision',
])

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

function loadFormsOrmAndSnapshot() {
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
      entityId: `forms:${toSnake(className)}`,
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
      return formsEncryptionMaps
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

describe('forms data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('forms', formsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'forms', declaration: formsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('forms')

    // Preserve standard table-json Data Exit behavior: no strategies, no table exclusions, no tenant-shared opt-in.
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'forms:form_invitation': ['token_hash'],
    })
  })

  it('classifies 100% of forms ORM entities and snapshot tables with exact column parity, scope rules, and credential exemption', () => {
    const { entities, snapshotTables } = loadFormsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(11)

    const declaredEntities = formsDataExit.gdprReturn?.entities ?? {}
    const expectedNonCredentialIds = entities
      .map((entry) => entry.entityId)
      .filter((entityId) => !POLICY_EXEMPT_CREDENTIAL_ENTITIES.has(entityId))
      .sort()
    expect(Object.keys(declaredEntities).sort()).toEqual(expectedNonCredentialIds)

    // Credential table forms_encryption_key remains policy-exempt (never projected).
    expect(declaredEntities['forms:forms_encryption_key']).toBeUndefined()

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      if (POLICY_EXEMPT_CREDENTIAL_ENTITIES.has(entry.entityId)) {
        expect(physicalColumns.has('wrapped_dek')).toBe(true)
        continue
      }

      // Scope rule check: every projected forms table is either directly tenant+org scoped
      // or parent-scoped via submission_id -> forms_form_submission(id) plus organization_id.
      expect(physicalColumns.has('organization_id')).toBe(true)
      if (PARENT_SCOPED_SUBMISSION_TABLES.has(entry.tableName)) {
        expect(physicalColumns.has('submission_id')).toBe(true)
      } else {
        expect(physicalColumns.has('tenant_id')).toBe(true)
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (SECRET_COLUMN_PATTERN.test(field)) {
          expect(ALLOWED_SECRET_LIKE_COLUMNS.has(field)).toBe(true)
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

      for (const denied of formsDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }
    }
  })

  it('omits opaque submission answers, inline binary blobs, and raw form schemas while preserving reviewed metadata', () => {
    const revisionProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        submission_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        organization_id: ORG_ID,
        revision_number: 2,
        data: Buffer.from('OPAQUE_ENVELOPE_CIPHERTEXT_ANSWER_BYTES'),
        encryption_key_version: 3,
        saved_at: '2026-12-01T10:00:00.000Z',
        saved_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        saved_by_role: 'respondent',
        change_source: 'user',
        changed_field_keys: ['full_name', 'consent'],
        change_summary: 'Submitted answers',
        anonymized_at: null,
      },
      formsDataExit.gdprReturn!.entities!['forms:form_submission_revision'],
    )
    expect(revisionProjected.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      submission_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      organization_id: ORG_ID,
      revision_number: 2,
      saved_by_role: 'respondent',
      changed_field_keys: ['full_name', 'consent'],
      change_summary: 'Submitted answers',
    })
    expect(revisionProjected.omittedFields).toEqual(['data', 'encryption_key_version'])
    expect(JSON.stringify(revisionProjected.projected)).not.toContain('OPAQUE_ENVELOPE_CIPHERTEXT_ANSWER_BYTES')

    const attachmentProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        submission_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        organization_id: ORG_ID,
        field_key: 'id_scan',
        kind: 'user_upload',
        file_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        payload_inline: Buffer.from('RAW_INLINE_BINARY_BLOB'),
        content_type: 'application/pdf',
        filename: 'signed.pdf',
        size_bytes: 2048,
        uploaded_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        uploaded_at: '2026-12-01T10:00:00.000Z',
        removed_at: null,
      },
      formsDataExit.gdprReturn!.entities!['forms:form_attachment'],
    )
    expect(attachmentProjected.projected).toMatchObject({
      field_key: 'id_scan',
      kind: 'user_upload',
      file_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      filename: 'signed.pdf',
    })
    expect(attachmentProjected.omittedFields).toEqual(['payload_inline'])
    expect(JSON.stringify(attachmentProjected.projected)).not.toContain('RAW_INLINE_BINARY_BLOB')

    const versionProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        form_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        version_number: 1,
        status: 'published',
        schema: { type: 'object', properties: { ssn: { type: 'string' } } },
        ui_schema: { type: 'VerticalLayout', elements: [] },
        roles: ['respondent', 'reviewer'],
        schema_hash: 'sha256-content-fingerprint',
        registry_version: '1.0.0',
        published_at: '2026-12-01T10:00:00.000Z',
        published_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        changelog: 'Initial release',
        archived_at: null,
        created_at: '2026-12-01T09:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      },
      formsDataExit.gdprReturn!.entities!['forms:form_version'],
    )
    expect(versionProjected.projected).toMatchObject({
      version_number: 1,
      roles: ['respondent', 'reviewer'],
      schema_hash: 'sha256-content-fingerprint',
    })
    expect(versionProjected.omittedFields).toEqual(['schema', 'tenant_id', 'ui_schema'])
  })

  it('projects strict nested allowlists on submit_metadata and distribution settings while omitting arbitrary keys', () => {
    const submissionProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        form_version_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        subject_type: 'customers:person',
        subject_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        status: 'submitted',
        started_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        submitted_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        first_saved_at: '2026-12-01T10:00:00.000Z',
        submitted_at: '2026-12-01T10:05:00.000Z',
        submit_metadata: {
          locale: 'en',
          ip: '203.0.113.10',
          userAgent: 'Mozilla/5.0',
          serverSubmittedAt: '2026-12-01T10:05:00.000Z',
          clientArbitrarySecret: 'DO_NOT_EXPORT_CLIENT_EXTRA',
          nestedBlob: { token: 'SECRET_NESTED' },
        },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
      },
      formsDataExit.gdprReturn!.entities!['forms:form_submission'],
    )
    expect(submissionProjected.projected).toMatchObject({
      status: 'submitted',
      submit_metadata: {
        locale: 'en',
        ip: '203.0.113.10',
        userAgent: 'Mozilla/5.0',
        serverSubmittedAt: '2026-12-01T10:05:00.000Z',
      },
    })
    expect(submissionProjected.omittedFields).toEqual(['tenant_id'])
    expect(submissionProjected.omittedNestedPaths).toEqual([
      'submit_metadata.clientArbitrarySecret',
      'submit_metadata.nestedBlob.token',
    ])

    const distributionProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        form_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        mode: 'open',
        public_slug: 'intake-2026',
        status: 'active',
        default_locale: 'en',
        require_customer_auth: false,
        allow_multiple_submissions: false,
        response_count: 5,
        settings: {
          embed: {
            enabled: true,
            allowedDomains: ['https://portal.example.com'],
            theme: 'auto',
            autoResize: true,
            internalFlag: 'OMIT_EMBED_EXTRA',
          },
          completion: {
            title: 'Thank you',
            message: 'Submission received.',
            redirectSecret: 'OMIT_COMPLETION_EXTRA',
          },
          captcha: true,
          unreviewedPassthrough: { webhookSecret: 'OMIT_WEBHOOK_SECRET' },
        },
        created_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
      },
      formsDataExit.gdprReturn!.entities!['forms:form_distribution'],
    )
    expect(distributionProjected.projected.settings).toEqual({
      embed: {
        enabled: true,
        allowedDomains: ['https://portal.example.com'],
        theme: 'auto',
        autoResize: true,
      },
      completion: {
        title: 'Thank you',
        message: 'Submission received.',
      },
      captcha: true,
    })
    expect(distributionProjected.omittedFields).toEqual(['tenant_id'])
    expect(distributionProjected.omittedNestedPaths).toEqual([
      'settings.completion.redirectSecret',
      'settings.embed.internalFlag',
      'settings.unreviewedPassthrough.webhookSecret',
    ])
  })

  it('projects decrypted form_invitation recipient PII while omitting token_hash, last_error, and tenant_id', async () => {
    const encryption = createEncryptionService()
    const encryptedInvitation = await encryption.encryptEntityPayload(
      'forms:form_invitation',
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        distribution_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        recipient_email: 'respondent@example.com',
        recipient_name: 'Maria Nowak',
        recipient_ref: 'ext-42',
        role: 'respondent',
        token_hash: 'sha256-bearer-token-hash-secret',
        status: 'sent',
        submission_id: null,
        locale: 'en',
        send_count: 1,
        last_error: 'SMTP AUTH error against internal-relay.local',
        created_by: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedInvitation.recipient_email)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedInvitation.recipient_name)).toBe(true)

    const decryptedInvitation = await encryption.decryptEntityPayload(
      'forms:form_invitation',
      encryptedInvitation,
      TENANT_ID,
      ORG_ID,
    )
    const projected = projectGdprReturnRecord(
      decryptedInvitation,
      formsDataExit.gdprReturn!.entities!['forms:form_invitation'],
    )
    expect(projected.projected).toMatchObject({
      recipient_email: 'respondent@example.com',
      recipient_name: 'Maria Nowak',
      recipient_ref: 'ext-42',
      status: 'sent',
      send_count: 1,
    })
    expect(projected.omittedFields).toEqual(['last_error', 'tenant_id', 'token_hash'])
    const serialized = JSON.stringify(projected.projected)
    expect(serialized).not.toContain('sha256-bearer-token-hash-secret')
    expect(serialized).not.toContain('internal-relay.local')
    expect(serialized).not.toContain(TENANT_ID)
  })
})
