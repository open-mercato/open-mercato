import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import {
  parseDecryptedFieldValue,
  TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import salesDataExit from '../data-exit'
import salesEncryptionMaps from '../encryption'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'order_customer_editable_statuses',
  'order_address_editable_statuses',
  'tracking_numbers',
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

function loadSalesOrmAndSnapshot() {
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
      entityId: `sales:${toSnake(className)}`,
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
      return salesEncryptionMaps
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

function parseDecryptedJsonColumns(
  row: Record<string, unknown>,
  jsonColumns: readonly string[],
): Record<string, unknown> {
  const out = { ...row }
  for (const col of jsonColumns) {
    if (typeof out[col] === 'string') {
      out[col] = parseDecryptedFieldValue(out[col])
    }
  }
  return out
}

describe('sales data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('sales', salesDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'sales', declaration: salesDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('sales')

    // Preserve standard table-json Data Exit behavior: no strategies replacing tables and no broad table exclusions.
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'sales:sales_quote': ['acceptance_token'],
    })
  })

  it('covers 100% of sales ORM entities and migration snapshot tables with exact column parity and safe policies', () => {
    const { entities, snapshotTables } = loadSalesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities.length).toBeGreaterThanOrEqual(30)

    const declaredEntities = salesDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = salesDataExit.exclude ?? {}
    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = Array.from(new Set([...Object.keys(declaredEntities), ...Object.keys(excludedEntities)])).sort()
    expect(coveredIds).toEqual(expectedIds)

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('cancel_idempotency_key')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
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

      for (const denied of salesDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }
    }
  })

  it('projects decrypted sales_order snapshots by leaf allowlist while omitting providerSettings, metadata, and opaque payloads', async () => {
    const encryption = createEncryptionService()
    const orderRow = {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      order_number: 'ORD-2026-0001',
      currency_code: 'EUR',
      status: 'confirmed',
      comments: 'Leave parcel at reception',
      internal_notes: 'VIP SLA tier',
      customer_snapshot: {
        customer: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
          kind: 'person',
          displayName: 'Jan Nowak',
          primaryEmail: 'jan@example.com',
          primaryPhone: '+48 600 999 000',
          personProfile: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
            firstName: 'Jan',
            lastName: 'Nowak',
            preferredName: 'Janek',
          },
          internalRiskScore: 99,
        },
        contact: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
          firstName: 'Ewa',
          lastName: 'Kowal',
          jobTitle: 'Buyer',
        },
        opaqueExtra: 'OMIT_CUSTOMER_EXTRA',
      },
      billing_address_snapshot: {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        addressLine1: 'Floriańska 5',
        city: 'Krakow',
        postalCode: '31-019',
        country: 'PL',
        customValues: { internalPin: 'SECRET_PIN_1234' },
      },
      shipping_address_snapshot: {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
        addressLine1: 'Wawelska 1',
        city: 'Krakow',
        country: 'PL',
      },
      address_custom_values: { deliveryDoorCode: 'SECRET_DOOR_4321' },
      shipping_method_snapshot: {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        code: 'courier_express',
        name: 'Courier Express',
        carrierCode: 'dhl',
        providerKey: 'carrier_dhl',
        baseRateNet: '15.00',
        baseRateGross: '18.45',
        currencyCode: 'EUR',
        metadata: { internalRouting: 'OMIT_META' },
        providerSettings: { apiKey: 'DHL_LIVE_SECRET_KEY' },
      },
      delivery_window_snapshot: {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
        code: 'morning',
        name: 'Morning slot',
        leadTimeDays: 1,
        cutoffTime: '14:00',
        timezone: 'Europe/Warsaw',
        internalQueue: 'OMIT_WINDOW_EXTRA',
      },
      payment_method_snapshot: {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff3',
        code: 'stripe_card',
        name: 'Card',
        providerKey: 'gateway_stripe',
        terms: 'immediate',
        metadata: { accountId: 'OMIT_PM_META' },
        providerSettings: { webhookSecret: 'STRIPE_LIVE_SECRET_KEY' },
      },
      totals_snapshot: {
        subtotalNetAmount: 100,
        subtotalGrossAmount: 123,
        grandTotalNetAmount: 100,
        grandTotalGrossAmount: 123,
        grandTotalGrossAmountExact: '123.0000',
        internalMargin: 42,
      },
      tax_info: {
        vatId: 'PL1234567890',
        reverseCharge: false,
        taxBreakdown: [{ rate: 23, amount: 23 }],
        opaqueTaxPayload: 'OMIT_TAX_EXTRA',
      },
      metadata: { internalWebhookPayload: 'OMIT_ORDER_META' },
      grand_total_net_amount: '100.0000',
      grand_total_gross_amount: '123.0000',
      totals_mode: 'computed',
      line_item_count: 1,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    }

    const encrypted = await encryption.encryptEntityPayload('sales:sales_order', orderRow, TENANT_ID, ORG_ID)
    expect(isEncryptedPayloadShape(encrypted.comments)).toBe(true)
    expect(isEncryptedPayloadShape(encrypted.customer_snapshot)).toBe(true)

    const decryptedRaw = await encryption.decryptEntityPayload('sales:sales_order', encrypted, TENANT_ID, ORG_ID)
    const decrypted = parseDecryptedJsonColumns(decryptedRaw, [
      'customer_snapshot',
      'billing_address_snapshot',
      'shipping_address_snapshot',
      'shipping_method_snapshot',
      'delivery_window_snapshot',
      'payment_method_snapshot',
      'totals_snapshot',
    ])

    const orderPolicy = salesDataExit.gdprReturn!.entities!['sales:sales_order']
    const result = projectGdprReturnRecord(decrypted, orderPolicy)

    expect(result.projected).toMatchObject({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      organization_id: ORG_ID,
      order_number: 'ORD-2026-0001',
      comments: 'Leave parcel at reception',
      internal_notes: 'VIP SLA tier',
      customer_snapshot: {
        customer: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
          kind: 'person',
          displayName: 'Jan Nowak',
          primaryEmail: 'jan@example.com',
          primaryPhone: '+48 600 999 000',
          personProfile: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
            firstName: 'Jan',
            lastName: 'Nowak',
            preferredName: 'Janek',
          },
        },
        contact: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
          firstName: 'Ewa',
          lastName: 'Kowal',
          jobTitle: 'Buyer',
        },
      },
      billing_address_snapshot: {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        addressLine1: 'Floriańska 5',
        city: 'Krakow',
        postalCode: '31-019',
        country: 'PL',
      },
      shipping_method_snapshot: {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        code: 'courier_express',
        name: 'Courier Express',
        carrierCode: 'dhl',
        providerKey: 'carrier_dhl',
        baseRateNet: '15.00',
        baseRateGross: '18.45',
        currencyCode: 'EUR',
      },
      delivery_window_snapshot: {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
        code: 'morning',
        name: 'Morning slot',
        leadTimeDays: 1,
        cutoffTime: '14:00',
        timezone: 'Europe/Warsaw',
      },
      payment_method_snapshot: {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff3',
        code: 'stripe_card',
        name: 'Card',
        providerKey: 'gateway_stripe',
        terms: 'immediate',
      },
      totals_snapshot: {
        subtotalNetAmount: 100,
        subtotalGrossAmount: 123,
        grandTotalNetAmount: 100,
        grandTotalGrossAmount: 123,
        grandTotalGrossAmountExact: '123.0000',
      },
      tax_info: {
        vatId: 'PL1234567890',
        reverseCharge: false,
      },
    })

    expect(result.omittedFields).toEqual(
      expect.arrayContaining(['address_custom_values', 'metadata', 'tenant_id']),
    )
    expect(result.omittedNestedPaths).toEqual(
      expect.arrayContaining([
        'customer_snapshot.customer.internalRiskScore',
        'customer_snapshot.opaqueExtra',
        'billing_address_snapshot.customValues.internalPin',
        'shipping_method_snapshot.metadata.internalRouting',
        'shipping_method_snapshot.providerSettings.apiKey',
        'delivery_window_snapshot.internalQueue',
        'payment_method_snapshot.metadata.accountId',
        'payment_method_snapshot.providerSettings.webhookSecret',
        'totals_snapshot.internalMargin',
        'tax_info.taxBreakdown',
        'tax_info.opaqueTaxPayload',
      ]),
    )
    const serialized = JSON.stringify(result.projected)
    for (const secret of [
      'DHL_LIVE_SECRET_KEY',
      'STRIPE_LIVE_SECRET_KEY',
      'SECRET_PIN_1234',
      'SECRET_DOOR_4321',
      'OMIT_ORDER_META',
      'OMIT_CUSTOMER_EXTRA',
      'OMIT_TAX_EXTRA',
      TENANT_ID,
    ]) {
      expect(serialized).not.toContain(secret)
    }

    // Fail-closed check: if a runtime decryptor leaves encrypted jsonb snapshots as raw JSON strings,
    // projectGdprReturnRecord omits them rather than exporting unprojected string payloads.
    const unparsedResult = projectGdprReturnRecord(decryptedRaw, orderPolicy)
    expect(unparsedResult.omittedFields).toEqual(
      expect.arrayContaining(['customer_snapshot', 'billing_address_snapshot', 'payment_method_snapshot']),
    )
    expect(JSON.stringify(unparsedResult.projected)).not.toContain('STRIPE_LIVE_SECRET_KEY')
  })

  it('omits sales_quote acceptance_token, opaque line/shipment/payment payloads, and cancel_idempotency_key while preserving allowed leaves', async () => {
    const encryption = createEncryptionService()

    const quoteProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        quote_number: 'Q-2026-0001',
        currency_code: 'EUR',
        acceptance_token: 'SECRET_PUBLIC_QUOTE_ACCEPT_TOKEN',
        comments: 'Valid for 14 days',
        metadata: { internalSource: 'OMIT_QUOTE_META' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      salesDataExit.gdprReturn!.entities!['sales:sales_quote'],
    )
    expect(quoteProjected.projected).toMatchObject({
      quote_number: 'Q-2026-0001',
      comments: 'Valid for 14 days',
    })
    expect(quoteProjected.omittedFields).toEqual(
      expect.arrayContaining(['acceptance_token', 'metadata', 'tenant_id']),
    )
    expect(JSON.stringify(quoteProjected.projected)).not.toContain('SECRET_PUBLIC_QUOTE_ACCEPT_TOKEN')

    const lineProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
        order_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        line_number: 1,
        kind: 'product',
        name: 'Ergonomic Desk',
        quantity: '2.0000',
        currency_code: 'EUR',
        unit_price_net: '50.0000',
        unit_price_gross: '61.5000',
        omnibus_reference_net_amount: '55.0000',
        omnibus_reference_net_currency_code: 'EUR',
        omnibus_reference_net_currency_decimal_places: 2,
        uom_snapshot: {
          version: 1,
          productId: 'prod-1',
          productVariantId: null,
          baseUnitCode: 'pc',
          enteredUnitCode: 'pc',
          enteredQuantity: '2',
          toBaseFactor: '1',
          normalizedQuantity: '2',
          rounding: { mode: 'half_up', scale: 4 },
          source: { conversionId: null, resolvedAt: '2026-12-01T10:00:00.000Z' },
          extraDebug: 'OMIT_UOM_EXTRA',
        },
        catalog_snapshot: { internalCost: '20.00' },
        promotion_snapshot: { internalRuleId: 'rule-99' },
        configuration: { hiddenOption: 'secret' },
        metadata: { traceId: 'trace-1' },
      },
      salesDataExit.gdprReturn!.entities!['sales:sales_order_line'],
    )
    expect(lineProjected.projected).toMatchObject({
      name: 'Ergonomic Desk',
      omnibus_reference_net_amount: '55.0000',
      omnibus_reference_net_currency_code: 'EUR',
      omnibus_reference_net_currency_decimal_places: 2,
      uom_snapshot: {
        version: 1,
        productId: 'prod-1',
        baseUnitCode: 'pc',
        rounding: { mode: 'half_up', scale: 4 },
        source: { conversionId: null, resolvedAt: '2026-12-01T10:00:00.000Z' },
      },
    })
    expect(lineProjected.omittedFields).toEqual(
      expect.arrayContaining(['catalog_snapshot', 'configuration', 'metadata', 'promotion_snapshot', 'tenant_id']),
    )
    expect(lineProjected.omittedNestedPaths).toEqual(['uom_snapshot.extraDebug'])

    const shipmentProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
        order_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        shipment_number: 'SHP-1',
        carrier_name: 'DHL',
        tracking_numbers: ['DHL-001', 'DHL-002'],
        items_snapshot: [{ id: 'si-1', orderLineId: 'ol-1', quantity: 2, metadata: { secret: 'OMIT_ITEM_META' } }],
        metadata: { labelApiToken: 'OMIT_SHIPMENT_META' },
      },
      salesDataExit.gdprReturn!.entities!['sales:sales_shipment'],
    )
    expect(shipmentProjected.projected).toMatchObject({
      shipment_number: 'SHP-1',
      tracking_numbers: ['DHL-001', 'DHL-002'],
    })
    expect(shipmentProjected.omittedFields).toEqual(
      expect.arrayContaining(['items_snapshot', 'metadata', 'tenant_id']),
    )

    const recurrenceProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        order_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        frequency: 'monthly',
        starts_on: '2026-01-01',
        next_invoice_on: '2027-01-01',
        status: 'cancelled',
        cancel_idempotency_key: 'IDEMPOTENCY_SECRET_KEY',
        cancel_result: {
          creditMemoIds: ['cm-1', 'cm-2'],
          internalErrorTrace: 'OMIT_CANCEL_TRACE',
        },
      },
      salesDataExit.gdprReturn!.entities!['sales:sales_order_recurrence'],
    )
    expect(recurrenceProjected.projected).toMatchObject({
      frequency: 'monthly',
      status: 'cancelled',
      cancel_result: { creditMemoIds: ['cm-1', 'cm-2'] },
    })
    expect(recurrenceProjected.omittedFields).toEqual(['cancel_idempotency_key', 'tenant_id'])
    expect(recurrenceProjected.omittedNestedPaths).toEqual(['cancel_result.internalErrorTrace'])

    const encryptedChannel = await encryption.encryptEntityPayload(
      'sales:sales_channel',
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd6',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'EU Store',
        code: 'eu-store',
        contact_email: 'store@example.com',
        contact_phone: '+48 22 100 200',
        city: 'Warsaw',
        country: 'PL',
        is_active: true,
        metadata: { posTerminalSecret: 'OMIT_CHANNEL_META' },
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedChannel = await encryption.decryptEntityPayload(
      'sales:sales_channel',
      encryptedChannel,
      TENANT_ID,
      ORG_ID,
    )
    const channelProjected = projectGdprReturnRecord(
      decryptedChannel,
      salesDataExit.gdprReturn!.entities!['sales:sales_channel'],
    )
    expect(channelProjected.projected).toMatchObject({
      name: 'EU Store',
      contact_email: 'store@example.com',
      contact_phone: '+48 22 100 200',
      city: 'Warsaw',
    })
    expect(channelProjected.omittedFields).toEqual(['metadata', 'tenant_id'])

    const encryptedDocAddress = await encryption.encryptEntityPayload(
      'sales:sales_document_address',
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd7',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        document_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        document_kind: 'order',
        address_line1: 'Main Street 1',
        city: 'Gdansk',
        country: 'PL',
        custom_values: { buzzer: 'SECRET_BUZZER_777' },
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedDocAddress = await encryption.decryptEntityPayload(
      'sales:sales_document_address',
      encryptedDocAddress,
      TENANT_ID,
      ORG_ID,
    )
    const docAddressProjected = projectGdprReturnRecord(
      decryptedDocAddress,
      salesDataExit.gdprReturn!.entities!['sales:sales_document_address'],
    )
    expect(docAddressProjected.projected).toMatchObject({
      address_line1: 'Main Street 1',
      city: 'Gdansk',
      country: 'PL',
    })
    expect(docAddressProjected.omittedFields).toEqual(['custom_values', 'tenant_id'])
    expect(JSON.stringify(docAddressProjected.projected)).not.toContain('SECRET_BUZZER_777')
  })
})
