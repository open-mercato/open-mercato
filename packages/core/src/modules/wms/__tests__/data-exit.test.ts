import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import wmsDataExit from '../data-exit'
import wmsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const LOCATION_ID = '44444444-4444-4444-8444-444444444444'
const LOCATION_TO_ID = '44444444-4444-4444-8444-444444444445'
const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
const LOT_ID = '77777777-7777-4777-8777-777777777777'
const ORDER_ID = '88888888-8888-4888-8888-888888888888'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const ASN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const VENDOR_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['serial_numbers'])

const EXPECTED_ENTITIES = [
  'wms:asn',
  'wms:inventory_balance',
  'wms:inventory_lot',
  'wms:inventory_movement',
  'wms:inventory_reservation',
  'wms:product_inventory_profile',
  'wms:putaway_task',
  'wms:receiving_line',
  'wms:sales_order_warehouse_assignment',
  'wms:warehouse',
  'wms:warehouse_location',
  'wms:warehouse_zone',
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

function loadWmsOrmAndSnapshot() {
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
      entityId: `wms:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('wms data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('wms', wmsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'wms', declaration: wmsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('wms')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy registration unchanged.
    expect(wmsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'wms.staff_attribution',
        subjectKinds: ['auth:user'],
        identifierKinds: ['user_id'],
        tables: ['wms_inventory_movements', 'wms_putaway_tasks', 'wms_sales_order_warehouse_assignments'],
        handler: 'wmsActorPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'dependant',
        eraseOrder: 60,
        capabilities: ['erase', 'retention'],
      }),
    ])
    expect(Object.keys(wmsPrivacy.exemptTables ?? {}).sort()).toEqual([
      'wms_asns',
      'wms_inventory_balances',
      'wms_inventory_lots',
      'wms_inventory_reservations',
      'wms_product_inventory_profiles',
      'wms_receiving_lines',
      'wms_warehouse_locations',
      'wms_warehouse_zones',
      'wms_warehouses',
    ])
  })

  it('covers 100% of wms ORM entities and migration snapshot tables with strict tenant+org scoping and safe allowlists', () => {
    const { entities, snapshotTables } = loadWmsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(12)

    const declaredEntities = wmsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every wms table carries non-null tenant_id and non-null organization_id.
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
        expect(field).not.toBe('metadata')
        expect(field).not.toBe('constraints')
        expect(field).not.toBe('idempotency_key')
        expect(field).not.toBe('putaway_key')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
    }
  })

  it('projects warehouse, zone, location, and profile records while omitting metadata, constraints, and tenant_id', () => {
    const warehouse = projectGdprReturnRecord(
      {
        id: WAREHOUSE_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Central DC',
        code: 'DC-01',
        is_active: true,
        is_primary: true,
        address_line1: '100 Logistics Way',
        city: 'Warsaw',
        postal_code: '00-001',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        metadata: { internalTag: 'OMIT_WAREHOUSE_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-02T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:warehouse'],
    )
    expect(warehouse.projected.code).toBe('DC-01')
    expect(warehouse.projected.city).toBe('Warsaw')
    expect(warehouse.omittedFields).toEqual(['metadata', 'tenant_id'])
    expect(JSON.stringify(warehouse.projected)).not.toContain('OMIT_')

    const zone = projectGdprReturnRecord(
      {
        id: '33333333-3333-4333-8333-333333333334',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        code: 'Z-COLD',
        name: 'Cold Storage',
        priority: 1,
        metadata: { sensorSecret: 'OMIT_ZONE_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:warehouse_zone'],
    )
    expect(zone.projected.code).toBe('Z-COLD')
    expect(zone.omittedFields).toEqual(['metadata', 'tenant_id'])

    const location = projectGdprReturnRecord(
      {
        id: LOCATION_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        code: 'A-01-01',
        type: 'bin',
        parent_id: null,
        is_active: true,
        capacity_units: '100.0000',
        capacity_weight: '500.0000',
        constraints: { hazmatClass: 'OMIT_CONSTRAINTS_BAG' },
        metadata: { internal: 'OMIT_LOCATION_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:warehouse_location'],
    )
    expect(location.projected.code).toBe('A-01-01')
    expect(location.projected.capacity_units).toBe('100.0000')
    expect(location.omittedFields).toEqual(['constraints', 'metadata', 'tenant_id'])
    expect(JSON.stringify(location.projected)).not.toContain('OMIT_')

    const profile = projectGdprReturnRecord(
      {
        id: '33333333-3333-4333-8333-333333333335',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        catalog_product_id: PRODUCT_ID,
        catalog_variant_id: VARIANT_ID,
        default_uom: 'pcs',
        track_lot: true,
        track_serial: false,
        track_expiration: true,
        default_strategy: 'fefo',
        reorder_point: '10.0000',
        safety_stock: '5.0000',
        metadata: { internalRule: 'OMIT_PROFILE_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:product_inventory_profile'],
    )
    expect(profile.projected.default_strategy).toBe('fefo')
    expect(profile.omittedFields).toEqual(['metadata', 'tenant_id'])
  })

  it('projects inventory lot, balance, reservation, assignment, and movement records while omitting internal idempotency keys and metadata', () => {
    const lot = projectGdprReturnRecord(
      {
        id: LOT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        catalog_variant_id: VARIANT_ID,
        sku: 'SKU-001',
        lot_number: 'LOT-2026-01',
        batch_number: 'BATCH-9',
        manufactured_at: '2026-11-01T00:00:00.000Z',
        best_before_at: '2027-11-01T00:00:00.000Z',
        expires_at: '2028-11-01T00:00:00.000Z',
        status: 'available',
        metadata: { vendorInternal: 'OMIT_LOT_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:inventory_lot'],
    )
    expect(lot.projected.lot_number).toBe('LOT-2026-01')
    expect(lot.omittedFields).toEqual(['metadata', 'tenant_id'])

    const balance = projectGdprReturnRecord(
      {
        id: '33333333-3333-4333-8333-333333333336',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        location_id: LOCATION_ID,
        catalog_variant_id: VARIANT_ID,
        lot_id: LOT_ID,
        serial_number: 'SN-100',
        quantity_on_hand: '20.0000',
        quantity_reserved: '4.0000',
        quantity_allocated: '2.0000',
        quantity_available: '14.0000',
        metadata: { audit: 'OMIT_BALANCE_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:inventory_balance'],
    )
    expect(balance.projected.quantity_available).toBe('14.0000')
    expect(balance.omittedFields).toEqual(['metadata', 'tenant_id'])

    const reservation = projectGdprReturnRecord(
      {
        id: '33333333-3333-4333-8333-333333333337',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        catalog_variant_id: VARIANT_ID,
        lot_id: LOT_ID,
        serial_number: null,
        quantity: '4.0000',
        source_type: 'order',
        source_id: ORDER_ID,
        expires_at: '2026-12-15T00:00:00.000Z',
        status: 'active',
        idempotency_key: 'OMIT_RESERVATION_IDEMPOTENCY',
        metadata: { internal: 'OMIT_RES_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:inventory_reservation'],
    )
    expect(reservation.projected.source_id).toBe(ORDER_ID)
    expect(reservation.omittedFields).toEqual(['idempotency_key', 'metadata', 'tenant_id'])
    expect(JSON.stringify(reservation.projected)).not.toContain('OMIT_')

    const assignment = projectGdprReturnRecord(
      {
        id: '33333333-3333-4333-8333-333333333338',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        sales_order_id: ORDER_ID,
        warehouse_id: WAREHOUSE_ID,
        assigned_by: USER_ID,
        notes: 'Assigned to nearest DC',
        metadata: { internal: 'OMIT_ASSIGN_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:sales_order_warehouse_assignment'],
    )
    expect(assignment.projected.sales_order_id).toBe(ORDER_ID)
    expect(assignment.projected.assigned_by).toBe(USER_ID)
    expect(assignment.omittedFields).toEqual(['metadata', 'tenant_id'])

    const movement = projectGdprReturnRecord(
      {
        id: '33333333-3333-4333-8333-333333333339',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        location_from_id: LOCATION_ID,
        location_to_id: LOCATION_TO_ID,
        catalog_variant_id: VARIANT_ID,
        lot_id: LOT_ID,
        serial_number: null,
        quantity: '4.0000',
        type: 'putaway',
        reference_type: 'po',
        reference_id: ASN_ID,
        performed_by: USER_ID,
        performed_at: '2026-12-02T09:00:00.000Z',
        received_at: '2026-12-02T08:30:00.000Z',
        reason: 'Directed putaway',
        reason_code: 'PUTAWAY',
        idempotency_key: 'OMIT_MOVEMENT_IDEMPOTENCY',
        metadata: { putawayKey: 'OMIT_MOVEMENT_META' },
        created_at: '2026-12-02T09:00:00.000Z',
        updated_at: '2026-12-02T09:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:inventory_movement'],
    )
    expect(movement.projected.type).toBe('putaway')
    expect(movement.projected.performed_by).toBe(USER_ID)
    expect(movement.omittedFields).toEqual(['idempotency_key', 'metadata', 'tenant_id'])
    expect(JSON.stringify(movement.projected)).not.toContain('OMIT_')
  })

  it('projects ASN, receiving_line (including serial_numbers primitive array), and putaway_task while omitting putaway_key and metadata', () => {
    const asn = projectGdprReturnRecord(
      {
        id: ASN_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        vendor_id: VENDOR_ID,
        status: 'received',
        expected_at: '2026-12-03T10:00:00.000Z',
        reference_number: 'ASN-2026-0042',
        source_key: 'procurement.goods_receipt:gr-1',
        notes: 'Palletized delivery',
        metadata: { carrierRaw: 'OMIT_ASN_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-03T10:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:asn'],
    )
    expect(asn.projected.reference_number).toBe('ASN-2026-0042')
    expect(asn.projected.source_key).toBe('procurement.goods_receipt:gr-1')
    expect(asn.omittedFields).toEqual(['metadata', 'tenant_id'])

    const receivingLine = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        asn_id: ASN_ID,
        catalog_variant_id: VARIANT_ID,
        expected_qty: '2.0000',
        received_qty: '2.0000',
        lot_number: 'LOT-2026-01',
        serial_numbers: ['SN-001', 'SN-002'],
        qc_status: 'passed',
        target_staging_location_id: LOCATION_ID,
        rejection_reason: null,
        metadata: { inspectorPayload: 'OMIT_LINE_META' },
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-03T10:00:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:receiving_line'],
    )
    expect(receivingLine.projected.serial_numbers).toEqual(['SN-001', 'SN-002'])
    expect(receivingLine.omittedFields).toEqual(['metadata', 'tenant_id'])

    const putaway = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        warehouse_id: WAREHOUSE_ID,
        source_location_id: LOCATION_ID,
        target_location_id: LOCATION_TO_ID,
        catalog_variant_id: VARIANT_ID,
        lot_id: LOT_ID,
        serial_number: 'SN-001',
        quantity: '1.0000',
        status: 'open',
        assigned_to: USER_ID,
        priority: 5,
        putaway_key: 'OMIT_PUTAWAY_DEDUP_KEY',
        metadata: { putawayKey: 'OMIT_PUTAWAY_META' },
        created_at: '2026-12-03T10:05:00.000Z',
        updated_at: '2026-12-03T10:05:00.000Z',
        deleted_at: null,
      },
      wmsDataExit.gdprReturn!.entities!['wms:putaway_task'],
    )
    expect(putaway.projected.serial_number).toBe('SN-001')
    expect(putaway.projected.assigned_to).toBe(USER_ID)
    expect(putaway.omittedFields).toEqual(['metadata', 'putaway_key', 'tenant_id'])
    expect(JSON.stringify(putaway.projected)).not.toContain('OMIT_')
  })
})
