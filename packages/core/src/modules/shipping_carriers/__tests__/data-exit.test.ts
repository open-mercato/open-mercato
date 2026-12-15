import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import shippingCarriersDataExit from '../data-exit'
import shippingCarriersPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const SHIPMENT_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'shipping_carriers:carrier_shipment',
  'shipping_carriers:carrier_shipment_idempotency_key',
  'shipping_carriers:carrier_webhook_processed_event',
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

function loadShippingCarriersOrmAndSnapshot() {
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
      entityId: `shipping_carriers:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('shipping_carriers data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('shipping_carriers', shippingCarriersDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'shipping_carriers', declaration: shippingCarriersDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('shipping_carriers')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(shippingCarriersPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'shipping_carriers.shipments',
        subjectKinds: [],
        tables: ['carrier_shipments'],
        handler: 'shippingCarriersPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'dependant',
        eraseOrder: 45,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
    expect(Object.keys(shippingCarriersPrivacy.exemptTables ?? {}).sort()).toEqual([
      'carrier_shipment_idempotency_keys',
      'carrier_webhook_events',
    ])
  })

  it('covers 100% of shipping_carriers ORM entities and migration snapshot tables with strict scoping and safe column allowlists', () => {
    const { entities, snapshotTables } = loadShippingCarriersOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(3)

    const declaredEntities = shippingCarriersDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every shipping_carriers table carries non-null tenant_id and non-null organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('label_url')
        expect(field).not.toBe('label_data')
        expect(field).not.toBe('tracking_events')
        expect(field).not.toBe('idempotency_key')
        expect(field).not.toBe('request_hash')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
    }
  })

  it('projects safe carrier_shipment fields while omitting label_url, raw label_data, tracking_events, and tenant_id', () => {
    const result = projectGdprReturnRecord(
      {
        id: SHIPMENT_ID,
        order_id: ORDER_ID,
        provider_key: 'inpost',
        carrier_shipment_id: 'inpost-ship-999',
        tracking_number: '612345678901234567890123',
        unified_status: 'in_transit',
        carrier_status: 'dispatched_by_sender',
        label_url: 'https://carrier.example/labels/999.pdf?sig=SIGNED_CARRIER_TOKEN',
        label_data: 'JVBERi0xLjQKRAW_LABEL_PDF_PAYLOAD',
        tracking_events: [
          {
            status: 'in_transit',
            occurredAt: '2026-12-10T09:00:00.000Z',
            location: 'Warsaw Hub',
          },
        ],
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        last_webhook_at: '2026-12-10T09:05:00.000Z',
        last_polled_at: '2026-12-10T09:10:00.000Z',
        created_at: '2026-12-10T08:00:00.000Z',
        updated_at: '2026-12-10T09:10:00.000Z',
        deleted_at: null,
        extra_provider_payload: { secret: 'OMIT_CARRIER_EXTRA' },
      },
      shippingCarriersDataExit.gdprReturn!.entities!['shipping_carriers:carrier_shipment'],
    )

    expect(result.projected).toEqual({
      id: SHIPMENT_ID,
      order_id: ORDER_ID,
      provider_key: 'inpost',
      carrier_shipment_id: 'inpost-ship-999',
      tracking_number: '612345678901234567890123',
      unified_status: 'in_transit',
      carrier_status: 'dispatched_by_sender',
      organization_id: ORG_ID,
      last_webhook_at: '2026-12-10T09:05:00.000Z',
      last_polled_at: '2026-12-10T09:10:00.000Z',
      created_at: '2026-12-10T08:00:00.000Z',
      updated_at: '2026-12-10T09:10:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual([
      'extra_provider_payload',
      'label_data',
      'label_url',
      'tenant_id',
      'tracking_events',
    ])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('SIGNED_CARRIER_TOKEN')
    expect(serialized).not.toContain('RAW_LABEL_PDF_PAYLOAD')
    expect(serialized).not.toContain('Warsaw Hub')
    expect(serialized).not.toContain('OMIT_CARRIER_EXTRA')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects safe webhook event and shipment idempotency metadata while omitting idempotency keys, request hashes, and tenant_id', () => {
    const webhookEvent = projectGdprReturnRecord(
      {
        id: '55555555-5555-4555-8555-555555555551',
        provider_key: 'inpost',
        idempotency_key: 'inpost-evt-RAW_IDEM_KEY',
        event_type: 'shipment_status_changed',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        processed_at: '2026-12-10T09:05:00.000Z',
      },
      shippingCarriersDataExit.gdprReturn!.entities!['shipping_carriers:carrier_webhook_processed_event'],
    )
    expect(webhookEvent.projected).toEqual({
      id: '55555555-5555-4555-8555-555555555551',
      provider_key: 'inpost',
      event_type: 'shipment_status_changed',
      organization_id: ORG_ID,
      processed_at: '2026-12-10T09:05:00.000Z',
    })
    expect(webhookEvent.omittedFields).toEqual(['idempotency_key', 'tenant_id'])

    const idemKey = projectGdprReturnRecord(
      {
        id: '66666666-6666-4666-8666-666666666661',
        provider_key: 'inpost',
        idempotency_key: 'create-ship-IDEM_KEY',
        request_hash: 'sha256:INTERNAL_SHIPMENT_HASH',
        shipment_id: SHIPMENT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-10T08:00:00.000Z',
      },
      shippingCarriersDataExit.gdprReturn!.entities!['shipping_carriers:carrier_shipment_idempotency_key'],
    )
    expect(idemKey.projected).toEqual({
      id: '66666666-6666-4666-8666-666666666661',
      provider_key: 'inpost',
      shipment_id: SHIPMENT_ID,
      organization_id: ORG_ID,
      created_at: '2026-12-10T08:00:00.000Z',
    })
    expect(idemKey.omittedFields).toEqual(['idempotency_key', 'request_hash', 'tenant_id'])
  })
})
