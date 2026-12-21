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
import inboxOpsDataExit from '../data-exit'
import inboxOpsEncryptionMaps from '../encryption'
import inboxOpsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_NON_SECRET_COLUMNS = new Set([
  'content_hash',
  'llm_tokens_used',
])

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'references',
  'attachment_ids',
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

function loadInboxOpsOrmAndSnapshot() {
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
      entityId: `inbox_ops:${toSnake(className)}`,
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
      return inboxOpsEncryptionMaps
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

describe('inbox_ops data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit and erasure registration', () => {
    const validated = validateDataExitDeclaration('inbox_ops', inboxOpsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'inbox_ops', declaration: inboxOpsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('inbox_ops')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'inbox_ops:inbox_settings': ['webhook_secret'],
    })

    expect(inboxOpsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'inbox_ops.emails',
        handler: 'inboxOpsPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of inbox_ops ORM entities and migration snapshot tables with safe columns', () => {
    const { entities, snapshotTables } = loadInboxOpsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(6)

    const declaredEntities = inboxOpsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const denied of inboxOpsDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('webhook_secret')
        expect(field).not.toBe('metadata')
        expect(field).not.toBe('payload')
        expect(field).not.toBe('thread_messages')
        expect(field).not.toBe('participants')
        expect(field).not.toBe('translations')
        if (SECRET_COLUMN_PATTERN.test(field)) {
          expect(ALLOWED_NON_SECRET_COLUMNS.has(field)).toBe(true)
        }
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
    }
  })

  it('omits webhook_secret on inbox_settings and projects decrypted inbox_email while omitting opaque/object-array fields', async () => {
    const encryption = createEncryptionService()

    const encryptedSettings = await encryption.encryptEntityPayload(
      'inbox_ops:inbox_settings',
      {
        id: '10000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        inbox_address: 'orders@inbox.example.com',
        webhook_secret: 'whsec_SUPER_SECRET_SIGNING_KEY',
        is_active: true,
        working_language: 'en',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedSettings.webhook_secret)).toBe(true)

    const decryptedSettings = await encryption.decryptEntityPayload(
      'inbox_ops:inbox_settings',
      encryptedSettings,
      TENANT_ID,
      ORG_ID,
    )
    const settingsProjected = projectGdprReturnRecord(
      decryptedSettings,
      inboxOpsDataExit.gdprReturn!.entities!['inbox_ops:inbox_settings'],
    )
    expect(settingsProjected.projected).toEqual({
      id: '10000000-0000-4000-8000-000000000001',
      organization_id: ORG_ID,
      inbox_address: 'orders@inbox.example.com',
      is_active: true,
      working_language: 'en',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
      deleted_at: null,
    })
    expect(settingsProjected.omittedFields).toEqual(['tenant_id', 'webhook_secret'])

    const encryptedEmail = await encryption.encryptEntityPayload(
      'inbox_ops:inbox_email',
      {
        id: '20000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        message_id: '<msg-42@buyer.example>',
        content_hash: 'sha256-content-fingerprint',
        forwarded_by_address: 'buyer@example.com',
        forwarded_by_name: 'Buyer One',
        to_address: 'orders@inbox.example.com',
        subject: 'PO #1001',
        reply_to: 'buyer@example.com',
        in_reply_to: null,
        references: ['<msg-41@buyer.example>'],
        raw_text: 'Please send 10 widgets.',
        raw_html: '<p>Please send 10 widgets.</p>',
        cleaned_text: 'Please send 10 widgets.',
        thread_messages: [
          {
            from: { email: 'buyer@example.com', name: 'Buyer One' },
            to: [{ email: 'orders@inbox.example.com' }],
            date: '2026-12-10T10:00:00.000Z',
            body: 'Please send 10 widgets.',
            contentType: 'text',
            isForwarded: false,
          },
        ],
        detected_language: 'en',
        attachment_ids: ['30000000-0000-4000-8000-000000000001'],
        received_at: '2026-12-10T10:00:00.000Z',
        status: 'processed',
        processing_error: 'LLM provider key quota warning',
        is_active: true,
        metadata: { webhookSource: 'resend', internalTrace: 'abc' },
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:01:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedEmail.subject)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedEmail.raw_text)).toBe(true)

    const decryptedEmail = await encryption.decryptEntityPayload(
      'inbox_ops:inbox_email',
      encryptedEmail,
      TENANT_ID,
      ORG_ID,
    )
    const emailProjected = projectGdprReturnRecord(
      decryptedEmail,
      inboxOpsDataExit.gdprReturn!.entities!['inbox_ops:inbox_email'],
    )
    expect(emailProjected.projected).toMatchObject({
      id: '20000000-0000-4000-8000-000000000001',
      organization_id: ORG_ID,
      content_hash: 'sha256-content-fingerprint',
      forwarded_by_address: 'buyer@example.com',
      subject: 'PO #1001',
      raw_text: 'Please send 10 widgets.',
      references: ['<msg-41@buyer.example>'],
      attachment_ids: ['30000000-0000-4000-8000-000000000001'],
    })
    expect(emailProjected.omittedFields).toEqual([
      'metadata',
      'processing_error',
      'tenant_id',
      'thread_messages',
    ])
  })

  it('projects decrypted proposal, action, and discrepancy fields while omitting object arrays, dynamic translation maps, polymorphic payloads, and metadata', async () => {
    const encryption = createEncryptionService()

    const encryptedProposal = await encryption.encryptEntityPayload(
      'inbox_ops:inbox_proposal',
      {
        id: '40000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        inbox_email_id: '20000000-0000-4000-8000-000000000001',
        summary: 'Order request for 10 widgets',
        participants: [{ name: 'Buyer One', email: 'buyer@example.com', role: 'buyer' }],
        confidence: '0.94',
        detected_language: 'en',
        category: 'order',
        status: 'pending',
        possibly_incomplete: false,
        reviewed_by_user_id: null,
        reviewed_at: null,
        llm_model: 'gpt-4.1-mini',
        llm_tokens_used: 1200,
        working_language: 'en',
        translations: { pl: { summary: 'Zamowienie', actions: {}, translatedAt: '2026-12-10T10:02:00.000Z' } },
        is_active: true,
        metadata: { replySendClaimedAt: '2026-12-10T10:02:00.000Z' },
        created_at: '2026-12-10T10:01:00.000Z',
        updated_at: '2026-12-10T10:01:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedProposal = await encryption.decryptEntityPayload(
      'inbox_ops:inbox_proposal',
      encryptedProposal,
      TENANT_ID,
      ORG_ID,
    )
    const proposalProjected = projectGdprReturnRecord(
      decryptedProposal,
      inboxOpsDataExit.gdprReturn!.entities!['inbox_ops:inbox_proposal'],
    )
    expect(proposalProjected.projected).toMatchObject({
      summary: 'Order request for 10 widgets',
      llm_tokens_used: 1200,
    })
    expect(proposalProjected.omittedFields).toEqual([
      'metadata',
      'participants',
      'tenant_id',
      'translations',
    ])

    const encryptedAction = await encryption.encryptEntityPayload(
      'inbox_ops:inbox_proposal_action',
      {
        id: '50000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        proposal_id: '40000000-0000-4000-8000-000000000001',
        sort_order: 0,
        action_type: 'create_order',
        description: 'Create order for 10 widgets',
        payload: { customerName: 'Buyer One', lineItems: [{ productName: 'Widget', quantity: '10' }] },
        status: 'pending',
        confidence: '0.92',
        required_feature: 'sales.orders.manage',
        matched_entity_id: null,
        matched_entity_type: null,
        created_entity_id: null,
        created_entity_type: null,
        execution_error: 'Internal downstream error',
        executed_at: null,
        executed_by_user_id: null,
        is_active: true,
        metadata: { internal: true },
        created_at: '2026-12-10T10:01:00.000Z',
        updated_at: '2026-12-10T10:01:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedAction = await encryption.decryptEntityPayload(
      'inbox_ops:inbox_proposal_action',
      encryptedAction,
      TENANT_ID,
      ORG_ID,
    )
    const actionProjected = projectGdprReturnRecord(
      decryptedAction,
      inboxOpsDataExit.gdprReturn!.entities!['inbox_ops:inbox_proposal_action'],
    )
    expect(actionProjected.projected).toMatchObject({
      action_type: 'create_order',
      description: 'Create order for 10 widgets',
    })
    expect(actionProjected.omittedFields).toEqual([
      'execution_error',
      'metadata',
      'payload',
      'tenant_id',
    ])

    const encryptedDiscrepancy = await encryption.encryptEntityPayload(
      'inbox_ops:inbox_discrepancy',
      {
        id: '60000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        proposal_id: '40000000-0000-4000-8000-000000000001',
        action_id: '50000000-0000-4000-8000-000000000001',
        type: 'price_mismatch',
        severity: 'warning',
        description: 'Unit price differs from catalog',
        expected_value: '10.00',
        found_value: '9.50',
        resolved: false,
        metadata: { source: 'catalog' },
        created_at: '2026-12-10T10:01:00.000Z',
        updated_at: '2026-12-10T10:01:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedDiscrepancy = await encryption.decryptEntityPayload(
      'inbox_ops:inbox_discrepancy',
      encryptedDiscrepancy,
      TENANT_ID,
      ORG_ID,
    )
    const discrepancyProjected = projectGdprReturnRecord(
      decryptedDiscrepancy,
      inboxOpsDataExit.gdprReturn!.entities!['inbox_ops:inbox_discrepancy'],
    )
    expect(discrepancyProjected.projected).toMatchObject({
      description: 'Unit price differs from catalog',
      expected_value: '10.00',
      found_value: '9.50',
    })
    expect(discrepancyProjected.omittedFields).toEqual(['metadata', 'tenant_id'])
  })
})
