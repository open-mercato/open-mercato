import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { buildDataExitPlan } from '../lib/planner'
import { buildBatchQuery, readTableBatch, type RowDecryptor, type SqlExecutor } from '../lib/tableJsonExporter'
import type { TableDescriptor } from '../lib/scope'

type SnapshotTable = {
  name: string
  columns: Record<string, unknown>
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WEBHOOK_ID = '33333333-3333-4333-8333-333333333333'
const DELIVERY_ID = '44444444-4444-4444-8444-444444444444'

const WEBHOOKS_MODULE_ROOT = path.resolve(__dirname, '../../../../../webhooks/src/modules/webhooks')

function loadWebhooksTableDescriptors(): TableDescriptor[] {
  const snapshotPath = path.join(WEBHOOKS_MODULE_ROOT, 'migrations/.snapshot-open-mercato.json')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const entityByTable: Record<string, string> = {
    webhooks: 'webhooks:webhook_entity',
    webhook_deliveries: 'webhooks:webhook_delivery_entity',
    webhook_inbound_receipts: 'webhooks:webhook_inbound_receipt_entity',
    webhook_ingestions: 'webhooks:webhook_ingestion_entity',
    webhook_inbound_configs: 'webhooks:inbound_endpoint_config_entity',
  }

  return snapshot.tables.map((table) => ({
    entityId: entityByTable[table.name] ?? null,
    moduleId: 'webhooks',
    tableName: table.name,
    columns: Object.keys(table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

function readPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  return null
}

function loadDeclaredWebhooksDenyFields(): Record<string, string[]> {
  const declarationPath = path.join(WEBHOOKS_MODULE_ROOT, 'data-exit.ts')
  const sourceText = fs.readFileSync(declarationPath, 'utf8')
  const sourceFile = ts.createSourceFile(declarationPath, sourceText, ts.ScriptTarget.Latest, true)

  let denyFieldsObject: ts.ObjectLiteralExpression | null = null
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      readPropertyName(node.name) === 'denyFields' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      denyFieldsObject = node.initializer
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  if (!denyFieldsObject) {
    throw new Error('Could not locate denyFields object literal in webhooks data-exit.ts')
  }

  const result: Record<string, string[]> = {}
  for (const prop of (denyFieldsObject as ts.ObjectLiteralExpression).properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const entityId = readPropertyName(prop.name)
    if (!entityId || !ts.isArrayLiteralExpression(prop.initializer)) {
      throw new Error(`Expected array literal for denyFields entry "${entityId ?? '<unknown>'}"`)
    }
    const fields: string[] = []
    for (const element of prop.initializer.elements) {
      if (!ts.isStringLiteral(element) && !ts.isNoSubstitutionTemplateLiteral(element)) {
        throw new Error(`Expected string literal in denyFields["${entityId}"]`)
      }
      fields.push(element.text)
    }
    result[entityId] = fields
  }
  return result
}

describe('data exit webhooks denyFields enforcement (#13933)', () => {
  const tables = loadWebhooksTableDescriptors()
  const denyFields = loadDeclaredWebhooksDenyFields()

  const plan = buildDataExitPlan({
    tables,
    declarations: [{ moduleId: 'webhooks', denyFields }],
    scope: { tenantId: TENANT, organizationId: ORG },
    moduleIds: ['webhooks'],
  })

  it('omits webhook destination, custom headers, strategy config, and signing secrets from standard export plans', () => {
    const webhookItem = plan.items.find(
      (item) => item.kind === 'table' && item.entityId === 'webhooks:webhook_entity',
    )
    expect(webhookItem?.kind).toBe('table')
    if (!webhookItem || webhookItem.kind !== 'table') return

    for (const denied of ['secret', 'previous_secret', 'url', 'custom_headers', 'strategy_config']) {
      expect(webhookItem.plan.exportedColumns).not.toContain(denied)
      expect(plan.omittedColumns['webhooks:webhook_entity']).toContain(denied)
    }
    expect(webhookItem.plan.exportedColumns).toEqual(
      expect.arrayContaining([
        'id',
        'name',
        'description',
        'subscribed_events',
        'http_method',
        'is_active',
        'delivery_strategy',
        'organization_id',
      ]),
    )
  })

  it('omits delivery target_url, response_body, response_headers, and error_message from standard export plans', () => {
    const deliveryItem = plan.items.find(
      (item) => item.kind === 'table' && item.entityId === 'webhooks:webhook_delivery_entity',
    )
    expect(deliveryItem?.kind).toBe('table')
    if (!deliveryItem || deliveryItem.kind !== 'table') return

    for (const denied of ['target_url', 'response_body', 'response_headers', 'error_message']) {
      expect(deliveryItem.plan.exportedColumns).not.toContain(denied)
      expect(plan.omittedColumns['webhooks:webhook_delivery_entity']).toContain(denied)
    }
    expect(deliveryItem.plan.exportedColumns).toEqual(
      expect.arrayContaining([
        'id',
        'webhook_id',
        'event_type',
        'message_id',
        'payload',
        'status',
        'response_status',
        'attempt_number',
        'max_attempts',
        'duration_ms',
        'organization_id',
      ]),
    )
  })

  for (const mode of ['encrypted', 'plain'] as const) {
    it(`never selects or emits denied webhook or delivery columns in ${mode} mode JSONL batches`, async () => {
      const webhookItem = plan.items.find(
        (item) => item.kind === 'table' && item.entityId === 'webhooks:webhook_entity',
      )
      const deliveryItem = plan.items.find(
        (item) => item.kind === 'table' && item.entityId === 'webhooks:webhook_delivery_entity',
      )
      expect(webhookItem?.kind).toBe('table')
      expect(deliveryItem?.kind).toBe('table')
      if (!webhookItem || webhookItem.kind !== 'table' || !deliveryItem || deliveryItem.kind !== 'table') return

      const webhookQuery = buildBatchQuery(webhookItem.plan, { tenantId: TENANT, organizationId: ORG }, null, 100)
      for (const denied of ['"url"', '"custom_headers"', '"strategy_config"', '"secret"', '"previous_secret"']) {
        expect(webhookQuery.sql).not.toContain(denied)
      }

      const deliveryQuery = buildBatchQuery(deliveryItem.plan, { tenantId: TENANT, organizationId: ORG }, null, 100)
      for (const denied of ['"target_url"', '"response_body"', '"response_headers"', '"error_message"']) {
        expect(deliveryQuery.sql).not.toContain(denied)
      }

      const projectSelectedRow = (fullRow: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> => {
        const selected: Record<string, unknown> = {}
        for (const column of columns) {
          selected[column] = fullRow[column]
        }
        return selected
      }

      const decrypt: RowDecryptor = jest.fn(async (_entityId, row) => ({ ...row }))

      const fullWebhookRow: Record<string, unknown> = {
        id: WEBHOOK_ID,
        name: 'Orders Webhook',
        description: 'Publishes order events',
        url: 'https://hooks.example.com/ingest?token=LEAK_URL_TOKEN',
        secret: 'whsec_LEAK_SECRET',
        previous_secret: 'whsec_LEAK_PREV_SECRET',
        previous_secret_set_at: null,
        subscribed_events: ['sales.order.created'],
        http_method: 'POST',
        custom_headers: { Authorization: 'Bearer LEAK_AUTH_HEADER' },
        is_active: true,
        delivery_strategy: 'http',
        strategy_config: { bearerToken: 'LEAK_STRATEGY_SECRET' },
        max_retries: 10,
        timeout_ms: 15000,
        rate_limit_per_minute: 60,
        consecutive_failures: 0,
        auto_disable_threshold: 100,
        last_success_at: null,
        last_failure_at: null,
        integration_id: null,
        organization_id: ORG,
        tenant_id: TENANT,
        created_at: new Date('2026-12-01T00:00:00.000Z'),
        updated_at: new Date('2026-12-01T00:00:00.000Z'),
        deleted_at: null,
      }

      const execWebhook: SqlExecutor = jest.fn(async () => [
        projectSelectedRow(fullWebhookRow, webhookItem.plan.exportedColumns),
      ])

      const webhookBatch = await readTableBatch({
        exec: execWebhook,
        plan: webhookItem.plan,
        scope: { tenantId: TENANT, organizationId: ORG },
        mode,
        after: null,
        limit: 100,
        decrypt,
      })

      expect(webhookBatch.rows).toHaveLength(1)
      const exportedWebhook = webhookBatch.rows[0]
      expect(exportedWebhook).toMatchObject({
        id: WEBHOOK_ID,
        name: 'Orders Webhook',
        description: 'Publishes order events',
        subscribed_events: ['sales.order.created'],
        http_method: 'POST',
        is_active: true,
        delivery_strategy: 'http',
        organization_id: ORG,
      })
      for (const denied of ['url', 'secret', 'previous_secret', 'custom_headers', 'strategy_config']) {
        expect(exportedWebhook).not.toHaveProperty(denied)
      }
      const serializedWebhook = JSON.stringify(exportedWebhook)
      expect(serializedWebhook).not.toContain('LEAK_URL_TOKEN')
      expect(serializedWebhook).not.toContain('LEAK_SECRET')
      expect(serializedWebhook).not.toContain('LEAK_PREV_SECRET')
      expect(serializedWebhook).not.toContain('LEAK_AUTH_HEADER')
      expect(serializedWebhook).not.toContain('LEAK_STRATEGY_SECRET')

      const fullDeliveryRow: Record<string, unknown> = {
        id: DELIVERY_ID,
        webhook_id: WEBHOOK_ID,
        event_type: 'sales.order.created',
        message_id: 'msg_01',
        payload: { orderId: 'ord_123' },
        status: 'failed',
        response_status: 502,
        response_body: 'Upstream echoed Bearer LEAK_RESP_BODY',
        response_headers: { 'set-cookie': 'sid=LEAK_RESP_COOKIE' },
        error_message: 'POST https://hooks.example.com?token=LEAK_ERR_TOKEN failed',
        attempt_number: 2,
        max_attempts: 5,
        next_retry_at: null,
        duration_ms: 250,
        target_url: 'https://hooks.example.com?token=LEAK_TARGET_URL',
        enqueued_at: new Date('2026-12-01T00:00:00.000Z'),
        last_attempt_at: new Date('2026-12-01T00:01:00.000Z'),
        delivered_at: null,
        organization_id: ORG,
        tenant_id: TENANT,
        created_at: new Date('2026-12-01T00:00:00.000Z'),
        updated_at: new Date('2026-12-01T00:01:00.000Z'),
      }

      const execDelivery: SqlExecutor = jest.fn(async () => [
        projectSelectedRow(fullDeliveryRow, deliveryItem.plan.exportedColumns),
      ])

      const deliveryBatch = await readTableBatch({
        exec: execDelivery,
        plan: deliveryItem.plan,
        scope: { tenantId: TENANT, organizationId: ORG },
        mode,
        after: null,
        limit: 100,
        decrypt,
      })

      expect(deliveryBatch.rows).toHaveLength(1)
      const exportedDelivery = deliveryBatch.rows[0]
      expect(exportedDelivery).toMatchObject({
        id: DELIVERY_ID,
        webhook_id: WEBHOOK_ID,
        event_type: 'sales.order.created',
        message_id: 'msg_01',
        payload: { orderId: 'ord_123' },
        status: 'failed',
        response_status: 502,
        attempt_number: 2,
        max_attempts: 5,
        duration_ms: 250,
        organization_id: ORG,
      })
      for (const denied of ['target_url', 'response_body', 'response_headers', 'error_message']) {
        expect(exportedDelivery).not.toHaveProperty(denied)
      }
      const serializedDelivery = JSON.stringify(exportedDelivery)
      expect(serializedDelivery).not.toContain('LEAK_TARGET_URL')
      expect(serializedDelivery).not.toContain('LEAK_RESP_BODY')
      expect(serializedDelivery).not.toContain('LEAK_RESP_COOKIE')
      expect(serializedDelivery).not.toContain('LEAK_ERR_TOKEN')

      if (mode === 'plain') {
        expect(decrypt).toHaveBeenCalledTimes(2)
        for (const [, passedRow] of (decrypt as jest.Mock).mock.calls) {
          for (const denied of [
            'url',
            'secret',
            'previous_secret',
            'custom_headers',
            'strategy_config',
            'target_url',
            'response_body',
            'response_headers',
            'error_message',
          ]) {
            expect(passedRow).not.toHaveProperty(denied)
          }
        }
      } else {
        expect(decrypt).not.toHaveBeenCalled()
      }
    })
  }
})
