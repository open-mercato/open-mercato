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
import paymentGatewaysDataExit from '../data-exit'
import paymentGatewaysEncryptionMaps from '../encryption'
import paymentGatewaysPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PAYMENT_ID = '33333333-3333-4333-8333-333333333333'
const TRANSACTION_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'payment_gateways:gateway_payment_operation',
  'payment_gateways:gateway_session_initialization',
  'payment_gateways:gateway_transaction',
  'payment_gateways:webhook_processed_event',
]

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

function loadPaymentGatewaysOrmAndSnapshot() {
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
      entityId: `payment_gateways:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('payment_gateways data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('payment_gateways', paymentGatewaysDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'payment_gateways', declaration: paymentGatewaysDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('payment_gateways')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'payment_gateways:gateway_transaction': ['client_secret'],
      'payment_gateways:gateway_payment_operation': ['attempt_token'],
      'payment_gateways:gateway_session_initialization': ['claim_token'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(paymentGatewaysPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'payment_gateways.transactions',
        subjectKinds: [],
        tables: ['gateway_transactions', 'gateway_payment_operations'],
        handler: 'paymentGatewaysPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'dependant',
        eraseOrder: 35,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
    expect(Object.keys(paymentGatewaysPrivacy.exemptTables ?? {}).sort()).toEqual([
      'gateway_session_initializations',
      'gateway_webhook_events',
    ])
  })

  it('covers 100% of payment_gateways ORM entities and migration snapshot tables with strict scoping and default-deny columns', () => {
    const { entities, snapshotTables } = loadPaymentGatewaysOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = paymentGatewaysDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    const encryptedFieldsByEntity = new Map(
      paymentGatewaysEncryptionMaps.map((entry) => [entry.entityId, new Set(entry.fields.map((f) => f.field))]),
    )

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every payment_gateways table carries non-null tenant_id and non-null organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      for (const denied of paymentGatewaysDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()

      const encryptedFields = encryptedFieldsByEntity.get(entry.entityId) ?? new Set<string>()
      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('redirect_url')
        expect(field).not.toBe('gateway_metadata')
        expect(field).not.toBe('webhook_log')
        expect(field).not.toBe('result')
        expect(field).not.toBe('provider_idempotency_key')
        expect(field).not.toBe('operation_key')
        expect(field).not.toBe('idempotency_key')
        expect(encryptedFields.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
    }
  })

  it('projects safe gateway_transaction fields while omitting client_secret, redirect_url, gateway_metadata, webhook_log, and tenant_id', () => {
    const result = projectGdprReturnRecord(
      {
        id: TRANSACTION_ID,
        payment_id: PAYMENT_ID,
        provider_key: 'stripe',
        provider_session_id: 'cs_live_123456',
        gateway_payment_id: 'pi_live_123456',
        gateway_refund_id: null,
        unified_status: 'captured',
        gateway_status: 'succeeded',
        redirect_url: 'https://checkout.stripe.com/c/pay/cs_live_123456#SIGNED_SESSION_TOKEN',
        client_secret: 'pi_live_123456_secret_LIVE_CLIENT_SECRET',
        amount: '149.90',
        captured_amount: '149.90',
        refunded_amount: '0',
        currency_code: 'EUR',
        gateway_metadata: {
          clientSession: { token: 'SECRET_SESSION_BLOB' },
          providerData: { cardFingerprint: 'UNREVIEWED_PROVIDER_META' },
        },
        webhook_log: [
          {
            eventType: 'payment_intent.succeeded',
            receivedAt: '2026-12-10T10:00:00.000Z',
            idempotencyKey: 'evt_RAW_WEBHOOK_KEY',
            unifiedStatus: 'captured',
            processed: true,
          },
        ],
        last_webhook_at: '2026-12-10T10:00:00.000Z',
        last_polled_at: '2026-12-10T10:05:00.000Z',
        expires_at: '2026-12-10T11:00:00.000Z',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-10T09:55:00.000Z',
        updated_at: '2026-12-10T10:05:00.000Z',
        deleted_at: null,
        unreviewed_extra: 'OMIT_EXTRA',
      },
      paymentGatewaysDataExit.gdprReturn!.entities!['payment_gateways:gateway_transaction'],
    )

    expect(result.projected).toEqual({
      id: TRANSACTION_ID,
      payment_id: PAYMENT_ID,
      provider_key: 'stripe',
      provider_session_id: 'cs_live_123456',
      gateway_payment_id: 'pi_live_123456',
      gateway_refund_id: null,
      unified_status: 'captured',
      gateway_status: 'succeeded',
      amount: '149.90',
      captured_amount: '149.90',
      refunded_amount: '0',
      currency_code: 'EUR',
      last_webhook_at: '2026-12-10T10:00:00.000Z',
      last_polled_at: '2026-12-10T10:05:00.000Z',
      expires_at: '2026-12-10T11:00:00.000Z',
      organization_id: ORG_ID,
      created_at: '2026-12-10T09:55:00.000Z',
      updated_at: '2026-12-10T10:05:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual([
      'client_secret',
      'gateway_metadata',
      'redirect_url',
      'tenant_id',
      'unreviewed_extra',
      'webhook_log',
    ])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('LIVE_CLIENT_SECRET')
    expect(serialized).not.toContain('SIGNED_SESSION_TOKEN')
    expect(serialized).not.toContain('SECRET_SESSION_BLOB')
    expect(serialized).not.toContain('UNREVIEWED_PROVIDER_META')
    expect(serialized).not.toContain('evt_RAW_WEBHOOK_KEY')
    expect(serialized).not.toContain('OMIT_EXTRA')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects safe payment operation, session initialization, and webhook event metadata while omitting tokens, hashes, idempotency keys, and raw results', () => {
    const operation = projectGdprReturnRecord(
      {
        id: '55555555-5555-4555-8555-555555555551',
        operation_id: 'op-capture-1',
        transaction_id: TRANSACTION_ID,
        operation_type: 'capture',
        provider_key: 'stripe',
        request_hash: 'sha256:INTERNAL_REQUEST_HASH',
        provider_idempotency_key: 'idem_PROVIDER_KEY_1',
        status: 'succeeded',
        attempt_token: 'SECRET_ATTEMPT_TOKEN',
        attempt_count: 1,
        result: { status: 'captured', providerData: { rawCharge: 'SECRET_PROVIDER_PAYLOAD' } },
        reserved_amount: '149.90',
        lease_expires_at: null,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:01:00.000Z',
      },
      paymentGatewaysDataExit.gdprReturn!.entities!['payment_gateways:gateway_payment_operation'],
    )
    expect(operation.projected).toEqual({
      id: '55555555-5555-4555-8555-555555555551',
      operation_id: 'op-capture-1',
      transaction_id: TRANSACTION_ID,
      operation_type: 'capture',
      provider_key: 'stripe',
      status: 'succeeded',
      attempt_count: 1,
      reserved_amount: '149.90',
      lease_expires_at: null,
      organization_id: ORG_ID,
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:01:00.000Z',
    })
    expect(operation.omittedFields).toEqual([
      'attempt_token',
      'provider_idempotency_key',
      'request_hash',
      'result',
      'tenant_id',
    ])
    expect(JSON.stringify(operation.projected)).not.toContain('SECRET_ATTEMPT_TOKEN')
    expect(JSON.stringify(operation.projected)).not.toContain('SECRET_PROVIDER_PAYLOAD')
    expect(JSON.stringify(operation.projected)).not.toContain('INTERNAL_REQUEST_HASH')
    expect(JSON.stringify(operation.projected)).not.toContain('idem_PROVIDER_KEY_1')

    const sessionInit = projectGdprReturnRecord(
      {
        id: '66666666-6666-4666-8666-666666666661',
        operation_key: 'sess_INTERNAL_OP_KEY',
        provider_key: 'stripe',
        claim_token: '77777777-7777-4777-8777-777777777771',
        claimed_at: '2026-12-10T09:55:00.000Z',
        gateway_transaction_id: TRANSACTION_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-10T09:55:00.000Z',
        updated_at: '2026-12-10T09:55:02.000Z',
      },
      paymentGatewaysDataExit.gdprReturn!.entities!['payment_gateways:gateway_session_initialization'],
    )
    expect(sessionInit.projected).toEqual({
      id: '66666666-6666-4666-8666-666666666661',
      provider_key: 'stripe',
      claimed_at: '2026-12-10T09:55:00.000Z',
      gateway_transaction_id: TRANSACTION_ID,
      organization_id: ORG_ID,
      created_at: '2026-12-10T09:55:00.000Z',
      updated_at: '2026-12-10T09:55:02.000Z',
    })
    expect(sessionInit.omittedFields).toEqual(['claim_token', 'operation_key', 'tenant_id'])

    const webhookEvent = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888881',
        provider_key: 'stripe',
        idempotency_key: 'evt_SIGNATURE_IDEM_1',
        event_type: 'payment_intent.succeeded',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        processed_at: '2026-12-10T10:00:00.000Z',
      },
      paymentGatewaysDataExit.gdprReturn!.entities!['payment_gateways:webhook_processed_event'],
    )
    expect(webhookEvent.projected).toEqual({
      id: '88888888-8888-4888-8888-888888888881',
      provider_key: 'stripe',
      event_type: 'payment_intent.succeeded',
      organization_id: ORG_ID,
      processed_at: '2026-12-10T10:00:00.000Z',
    })
    expect(webhookEvent.omittedFields).toEqual(['idempotency_key', 'tenant_id'])
  })

  it('omits encrypted payment_gateways fields whether ciphertext or decrypted plaintext without leaking secrets', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const key = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          const entityId = /entity_id = \?/.test(sql) ? params[0] : null
          return paymentGatewaysEncryptionMaps
            .filter((entry) => entityId === null || entry.entityId === entityId)
            .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
        }),
      }
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
        createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
      }
      const encryption = new TenantDataEncryptionService(em as never, { kms })
      const encrypted = await encryption.encryptEntityPayload(
        'payment_gateways:gateway_transaction',
        {
          id: TRANSACTION_ID,
          payment_id: PAYMENT_ID,
          provider_key: 'stripe',
          unified_status: 'captured',
          amount: '50.00',
          captured_amount: '50.00',
          currency_code: 'EUR',
          client_secret: 'sk_live_SECRET_CLIENT',
          gateway_metadata: { rawProvider: 'RAW_PROVIDER_DATA' },
          webhook_log: [{ eventType: 'charge.succeeded', receivedAt: '2026-12-10T10:00:00.000Z', idempotencyKey: 'evt_1', unifiedStatus: 'captured', processed: true }],
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          created_at: '2026-12-10T10:00:00.000Z',
          updated_at: '2026-12-10T10:00:00.000Z',
        },
        TENANT_ID,
        ORG_ID,
      )
      expect(isEncryptedPayloadShape(encrypted.client_secret)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.gateway_metadata)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.webhook_log)).toBe(true)

      const projectedFromCiphertext = projectGdprReturnRecord(
        encrypted,
        paymentGatewaysDataExit.gdprReturn!.entities!['payment_gateways:gateway_transaction'],
      )
      expect(projectedFromCiphertext.omittedFields).toEqual([
        'client_secret',
        'gateway_metadata',
        'tenant_id',
        'webhook_log',
      ])
      expect(JSON.stringify(projectedFromCiphertext.projected)).not.toContain('sk_live_SECRET_CLIENT')
      expect(JSON.stringify(projectedFromCiphertext.projected)).not.toContain('RAW_PROVIDER_DATA')
      expect(Object.values(projectedFromCiphertext.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })
})
