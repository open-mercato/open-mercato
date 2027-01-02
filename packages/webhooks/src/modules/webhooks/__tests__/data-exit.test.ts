import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import webhooksDataExit from '../data-exit'
import webhooksEncryptionMaps from '../encryption'
import {
  DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS,
  DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS,
  WEBHOOK_DELIVERIES_TABLE,
  WEBHOOK_INGESTIONS_TABLE,
} from '../lib/retention'
import webhooksPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const WEBHOOK_ID = '33333333-3333-4333-8333-333333333333'
const DELIVERY_ID = '44444444-4444-4444-8444-444444444444'
const RECEIPT_ID = '55555555-5555-4555-8555-555555555555'
const INGESTION_ID = '66666666-6666-4666-8666-666666666666'
const CONFIG_ID = '77777777-7777-4777-8777-777777777777'
const CLAIM_TOKEN = '88888888-8888-4888-8888-888888888888'

const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/
const REVIEWED_NON_SECRET_TIMESTAMP_COLUMNS = new Set(['previous_secret_set_at'])
const REVIEWED_PRIMITIVE_ARRAY_JSON_COLUMNS = new Set(['webhooks:webhook_entity.subscribed_events'])

const EXPECTED_ENTITIES = [
  'webhooks:inbound_endpoint_config_entity',
  'webhooks:webhook_delivery_entity',
  'webhooks:webhook_entity',
  'webhooks:webhook_inbound_receipt_entity',
  'webhooks:webhook_ingestion_entity',
]

const NULLABLE_SCOPE_TABLES = new Set(['webhook_inbound_receipts'])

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

function loadWebhooksOrmAndSnapshot() {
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
      entityId: `webhooks:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('webhooks data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy, encryption, and retention intact', () => {
    const validated = validateDataExitDeclaration('webhooks', webhooksDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'webhooks', declaration: webhooksDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('webhooks')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'webhooks:webhook_entity': [
        'secret',
        'previous_secret',
        'url',
        'custom_headers',
        'strategy_config',
      ],
      'webhooks:webhook_delivery_entity': [
        'target_url',
        'response_body',
        'response_headers',
        'error_message',
      ],
      'webhooks:webhook_inbound_receipt_entity': ['delivery_claim_token'],
      'webhooks:webhook_ingestion_entity': ['claim_token'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(webhooksPrivacy.dataClasses).toEqual([])
    expect(Object.keys(webhooksPrivacy.exemptTables ?? {}).sort()).toEqual([
      'webhook_deliveries',
      'webhook_inbound_configs',
      'webhook_inbound_receipts',
      'webhook_ingestions',
      'webhooks',
    ])
    expect(webhooksEncryptionMaps.map((entry) => entry.entityId).sort()).toEqual([
      'webhooks:webhook_delivery_entity',
      'webhooks:webhook_entity',
      'webhooks:webhook_ingestion_entity',
    ])
    const webhookEncryptionFields = webhooksEncryptionMaps
      .find((entry) => entry.entityId === 'webhooks:webhook_entity')
      ?.fields.map((entry) => entry.field)
      .sort()
    expect(webhookEncryptionFields).toEqual(['custom_headers', 'previous_secret', 'secret'])
    const deliveryFields = webhooksEncryptionMaps.find((entry) => entry.entityId === 'webhooks:webhook_delivery_entity')
    expect(deliveryFields?.fields.map(({ field }) => field).sort()).toEqual(['payload', 'response_body', 'response_headers'])
    expect(WEBHOOK_DELIVERIES_TABLE).toBe('webhook_deliveries')
    expect(DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS).toBe(30)
    expect(WEBHOOK_INGESTIONS_TABLE).toBe('webhook_ingestions')
    expect(DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS).toBe(30)
  })

  it('covers 100% of webhooks ORM entities and snapshot tables with strict scoping and default-deny sensitive/opaque columns', () => {
    const { entities, snapshotTables } = loadWebhooksOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(5)

    const declaredEntities = webhooksDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    const forbiddenAllowFields = new Set([
      'tenant_id',
      'secret',
      'previous_secret',
      'url',
      'target_url',
      'custom_headers',
      'strategy_config',
      'payload',
      'headers',
      'response_body',
      'response_headers',
      'error_message',
      'handler_results',
      'delivery_claim_token',
      'delivery_claim_stage',
      'delivery_claim_expires_at',
      'claim_token',
      'claim_expires_at',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      if (NULLABLE_SCOPE_TABLES.has(entry.tableName)) {
        expect(entry.table.columns.tenant_id.nullable).toBe(true)
        expect(entry.table.columns.organization_id.nullable).toBe(true)
      } else {
        expect(entry.table.columns.tenant_id.nullable).toBeFalsy()
        expect(entry.table.columns.organization_id.nullable).toBeFalsy()
      }

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(forbiddenAllowFields.has(field)).toBe(false)
        if (!REVIEWED_NON_SECRET_TIMESTAMP_COLUMNS.has(field)) {
          expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        }
        expect(entry.table.columns[field].type).not.toBe('bytea')
        const qualified = `${entry.entityId}.${field}`
        if (!REVIEWED_PRIMITIVE_ARRAY_JSON_COLUMNS.has(qualified)) {
          expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
        }
      }

      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('denies secret-gated webhook and delivery fields in standard Data Exit exports while keeping non-sensitive columns exportable', () => {
    const { entities } = loadWebhooksOrmAndSnapshot()
    const entityById = new Map(entities.map((entry) => [entry.entityId, entry]))
    const denyFields = webhooksDataExit.denyFields ?? {}

    for (const [entityId, deniedColumns] of Object.entries(denyFields)) {
      const entry = entityById.get(entityId)
      expect(entry).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry!.table.columns))
      for (const column of deniedColumns) {
        expect(physicalColumns.has(column)).toBe(true)
      }
    }

    const webhookColumns = Object.keys(entityById.get('webhooks:webhook_entity')!.table.columns)
    const webhookDenied = new Set(denyFields['webhooks:webhook_entity'] ?? [])
    const webhookExported = webhookColumns.filter((column) => !webhookDenied.has(column))

    for (const sensitive of ['secret', 'previous_secret', 'url', 'custom_headers', 'strategy_config']) {
      expect(webhookDenied.has(sensitive)).toBe(true)
      expect(webhookExported).not.toContain(sensitive)
    }
    for (const nonSensitive of [
      'id',
      'name',
      'description',
      'previous_secret_set_at',
      'subscribed_events',
      'http_method',
      'is_active',
      'delivery_strategy',
      'max_retries',
      'timeout_ms',
      'rate_limit_per_minute',
      'consecutive_failures',
      'auto_disable_threshold',
      'last_success_at',
      'last_failure_at',
      'integration_id',
      'organization_id',
      'tenant_id',
      'created_at',
      'updated_at',
      'deleted_at',
    ]) {
      expect(webhookExported).toContain(nonSensitive)
    }

    const deliveryColumns = Object.keys(entityById.get('webhooks:webhook_delivery_entity')!.table.columns)
    const deliveryDenied = new Set(denyFields['webhooks:webhook_delivery_entity'] ?? [])
    const deliveryExported = deliveryColumns.filter((column) => !deliveryDenied.has(column))

    for (const sensitive of ['target_url', 'response_body', 'response_headers', 'error_message']) {
      expect(deliveryDenied.has(sensitive)).toBe(true)
      expect(deliveryExported).not.toContain(sensitive)
    }
    for (const nonSensitive of [
      'id',
      'webhook_id',
      'event_type',
      'message_id',
      'payload',
      'status',
      'response_status',
      'attempt_number',
      'max_attempts',
      'next_retry_at',
      'duration_ms',
      'enqueued_at',
      'last_attempt_at',
      'delivered_at',
      'organization_id',
      'tenant_id',
      'created_at',
      'updated_at',
    ]) {
      expect(deliveryExported).toContain(nonSensitive)
    }
  })

  it('projects safe webhook_entity metadata and omits secrets, destination url, custom_headers, and strategy_config', () => {
    const projection = projectGdprReturnRecord(
      {
        id: WEBHOOK_ID,
        name: 'Order webhook',
        description: 'Publishes order updates',
        url: 'https://hooks.example.test/services/OMIT_WEBHOOK_URL_TOKEN',
        secret: 'whsec_OMIT_SIGNING_SECRET',
        previous_secret: 'whsec_OMIT_PREV_SECRET',
        previous_secret_set_at: '2026-12-01T00:00:00.000Z',
        subscribed_events: ['sales.order.created', 'sales.order.updated'],
        http_method: 'POST',
        custom_headers: { Authorization: 'Bearer OMIT_HEADER_SECRET', 'X-App': 'erp' },
        is_active: true,
        delivery_strategy: 'http',
        strategy_config: { bearerToken: 'OMIT_STRATEGY_SECRET' },
        max_retries: 10,
        timeout_ms: 15000,
        rate_limit_per_minute: 60,
        consecutive_failures: 0,
        auto_disable_threshold: 100,
        last_success_at: '2026-12-14T10:00:00.000Z',
        last_failure_at: null,
        integration_id: 'erp-sync',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-12-14T10:00:00.000Z',
        deleted_at: null,
        extra_column: 'OMIT_EXTRA',
      },
      webhooksDataExit.gdprReturn!.entities!['webhooks:webhook_entity'],
    )

    expect(projection.projected).toEqual({
      id: WEBHOOK_ID,
      name: 'Order webhook',
      description: 'Publishes order updates',
      previous_secret_set_at: '2026-12-01T00:00:00.000Z',
      subscribed_events: ['sales.order.created', 'sales.order.updated'],
      http_method: 'POST',
      is_active: true,
      delivery_strategy: 'http',
      max_retries: 10,
      timeout_ms: 15000,
      rate_limit_per_minute: 60,
      consecutive_failures: 0,
      auto_disable_threshold: 100,
      last_success_at: '2026-12-14T10:00:00.000Z',
      last_failure_at: null,
      integration_id: 'erp-sync',
      organization_id: ORG_ID,
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-12-14T10:00:00.000Z',
      deleted_at: null,
    })
    expect(projection.omittedFields).toEqual([
      'custom_headers',
      'extra_column',
      'previous_secret',
      'secret',
      'strategy_config',
      'tenant_id',
      'url',
    ])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_WEBHOOK_URL_TOKEN')
    expect(serialized).not.toContain('OMIT_SIGNING_SECRET')
    expect(serialized).not.toContain('OMIT_PREV_SECRET')
    expect(serialized).not.toContain('OMIT_HEADER_SECRET')
    expect(serialized).not.toContain('OMIT_STRATEGY_SECRET')
  })

  it('projects safe webhook_delivery_entity metadata and omits target_url, payload, response body/headers, and error_message', () => {
    const projection = projectGdprReturnRecord(
      {
        id: DELIVERY_ID,
        webhook_id: WEBHOOK_ID,
        event_type: 'sales.order.created',
        message_id: 'msg_01',
        payload: { customerEmail: 'OMIT_DELIVERY_PII@example.test' },
        status: 'failed',
        response_status: 502,
        response_body: 'Upstream error echoing Bearer OMIT_RESP_BODY',
        response_headers: { 'set-cookie': 'sid=OMIT_RESP_COOKIE' },
        error_message: 'POST https://hooks.example.test?key=OMIT_ERR_KEY failed',
        attempt_number: 3,
        max_attempts: 10,
        next_retry_at: '2026-12-14T10:15:00.000Z',
        duration_ms: 420,
        target_url: 'https://hooks.example.test?key=OMIT_TARGET_URL_KEY',
        enqueued_at: '2026-12-14T10:00:00.000Z',
        last_attempt_at: '2026-12-14T10:05:00.000Z',
        delivered_at: null,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-14T10:00:00.000Z',
        updated_at: '2026-12-14T10:05:00.000Z',
      },
      webhooksDataExit.gdprReturn!.entities!['webhooks:webhook_delivery_entity'],
    )

    expect(projection.projected).toEqual({
      id: DELIVERY_ID,
      webhook_id: WEBHOOK_ID,
      event_type: 'sales.order.created',
      message_id: 'msg_01',
      status: 'failed',
      response_status: 502,
      attempt_number: 3,
      max_attempts: 10,
      next_retry_at: '2026-12-14T10:15:00.000Z',
      duration_ms: 420,
      enqueued_at: '2026-12-14T10:00:00.000Z',
      last_attempt_at: '2026-12-14T10:05:00.000Z',
      delivered_at: null,
      organization_id: ORG_ID,
      created_at: '2026-12-14T10:00:00.000Z',
      updated_at: '2026-12-14T10:05:00.000Z',
    })
    expect(projection.omittedFields).toEqual([
      'error_message',
      'payload',
      'response_body',
      'response_headers',
      'target_url',
      'tenant_id',
    ])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_DELIVERY_PII')
    expect(serialized).not.toContain('OMIT_RESP_BODY')
    expect(serialized).not.toContain('OMIT_RESP_COOKIE')
    expect(serialized).not.toContain('OMIT_ERR_KEY')
    expect(serialized).not.toContain('OMIT_TARGET_URL_KEY')
  })

  it('projects safe webhook_inbound_receipt_entity, webhook_ingestion_entity, and inbound_endpoint_config_entity metadata', () => {
    const receiptProjection = projectGdprReturnRecord(
      {
        id: RECEIPT_ID,
        endpoint_id: 'stripe-main',
        message_id: 'evt_123',
        provider_key: 'stripe',
        event_type: 'payment_intent.succeeded',
        ingestion_id: INGESTION_ID,
        dispatch_queued: true,
        received_event_published: true,
        delivery_claim_token: CLAIM_TOKEN,
        delivery_claim_stage: 'dispatch',
        delivery_claim_expires_at: '2026-12-14T10:01:00.000Z',
        organization_id: null,
        tenant_id: TENANT_ID,
        created_at: '2026-12-14T10:00:00.000Z',
      },
      webhooksDataExit.gdprReturn!.entities!['webhooks:webhook_inbound_receipt_entity'],
    )

    expect(receiptProjection.projected).toEqual({
      id: RECEIPT_ID,
      endpoint_id: 'stripe-main',
      message_id: 'evt_123',
      provider_key: 'stripe',
      event_type: 'payment_intent.succeeded',
      ingestion_id: INGESTION_ID,
      dispatch_queued: true,
      received_event_published: true,
      organization_id: null,
      created_at: '2026-12-14T10:00:00.000Z',
    })
    expect(receiptProjection.omittedFields).toEqual([
      'delivery_claim_expires_at',
      'delivery_claim_stage',
      'delivery_claim_token',
      'tenant_id',
    ])
    expect(JSON.stringify(receiptProjection.projected)).not.toContain(CLAIM_TOKEN)

    const ingestionProjection = projectGdprReturnRecord(
      {
        id: INGESTION_ID,
        source_key: 'stripe',
        event_type: 'payment_intent.succeeded',
        external_message_id: 'evt_123',
        payload: { email: 'OMIT_INGESTION_PII@example.test' },
        headers: { authorization: 'Bearer OMIT_INGESTION_HEADER' },
        status: 'processed',
        error_message: 'OMIT_INGESTION_ERROR',
        processed_at: '2026-12-14T10:00:02.000Z',
        handler_count: 1,
        handler_results: [{ handlerId: 'payments', ok: true, detail: 'OMIT_HANDLER_RESULT' }],
        duration_ms: 85,
        claim_token: CLAIM_TOKEN,
        claim_expires_at: '2026-12-14T10:05:00.000Z',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-14T10:00:00.000Z',
        updated_at: '2026-12-14T10:00:02.000Z',
      },
      webhooksDataExit.gdprReturn!.entities!['webhooks:webhook_ingestion_entity'],
    )

    expect(ingestionProjection.projected).toEqual({
      id: INGESTION_ID,
      source_key: 'stripe',
      event_type: 'payment_intent.succeeded',
      external_message_id: 'evt_123',
      status: 'processed',
      processed_at: '2026-12-14T10:00:02.000Z',
      handler_count: 1,
      duration_ms: 85,
      organization_id: ORG_ID,
      created_at: '2026-12-14T10:00:00.000Z',
      updated_at: '2026-12-14T10:00:02.000Z',
    })
    expect(ingestionProjection.omittedFields).toEqual([
      'claim_expires_at',
      'claim_token',
      'error_message',
      'handler_results',
      'headers',
      'payload',
      'tenant_id',
    ])
    const serializedIngestion = JSON.stringify(ingestionProjection.projected)
    expect(serializedIngestion).not.toContain('OMIT_INGESTION_PII')
    expect(serializedIngestion).not.toContain('OMIT_INGESTION_HEADER')
    expect(serializedIngestion).not.toContain('OMIT_INGESTION_ERROR')
    expect(serializedIngestion).not.toContain('OMIT_HANDLER_RESULT')
    expect(serializedIngestion).not.toContain(CLAIM_TOKEN)

    const configProjection = projectGdprReturnRecord(
      {
        id: CONFIG_ID,
        source_key: 'stripe',
        is_active: true,
        integration_id: 'gateway_stripe',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-12-14T10:00:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      webhooksDataExit.gdprReturn!.entities!['webhooks:inbound_endpoint_config_entity'],
    )

    expect(configProjection.projected).toEqual({
      id: CONFIG_ID,
      source_key: 'stripe',
      is_active: true,
      integration_id: 'gateway_stripe',
      organization_id: ORG_ID,
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-12-14T10:00:00.000Z',
    })
    expect(configProjection.omittedFields).toEqual([
      'extra_column',
      'tenant_id',
    ])
  })
})
