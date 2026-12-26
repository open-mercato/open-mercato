import type { EntityManager, EntityName } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue, type TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  canonicalJson,
  selectRowsByIds,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import {
  Asn,
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  PutawayTask,
  ReceivingLine,
  SalesOrderWarehouseAssignment,
  Warehouse,
  WarehouseLocation,
  WarehouseZone,
} from '../../data/entities'
import { verifyBalances } from '../inventoryReconciliation'
import {
  buildAsnRows,
  buildAssignmentRows,
  buildBalanceRows,
  buildLocationRows,
  buildLotRows,
  buildMovementRows,
  buildProfileRows,
  buildPutawayTaskRows,
  buildReceivingLineRows,
  buildReservationRows,
  buildWarehouseRows,
  buildZoneRows,
  type WmsDatasetPlan,
} from './generator'
import { captureWmsTableCounts } from './setup'
import {
  WMS_ENTITY_ID_BY_TABLE,
  WMS_SEED_TABLES,
  WMS_STATIC_JSONB_COLUMNS,
  type WmsManifestCounts,
  type WmsSeedTable,
} from './types'

export type WmsVerifyResult = {
  ok: boolean
  failures: string[]
  checked: {
    counts: number
    reconciliationMode: 'full-warehouses' | 'sampled-variants'
    reconcilerChecks: number
    encryptedRows: number
  }
}

export const FULL_RECONCILER_MOVEMENT_THRESHOLD = 25_000
const RESERVATION_DECRYPT_CHUNK = 1_000
const BALANCE_SCAN_CHUNK = 2_000
const ENCRYPTION_SAMPLE_LIMIT = 10
const SAMPLED_VARIANT_RECONCILE_LIMIT = 20

const ENTITY_CLASS_BY_TABLE: Record<WmsSeedTable, EntityName<object>> = {
  wms_warehouses: Warehouse,
  wms_warehouse_zones: WarehouseZone,
  wms_warehouse_locations: WarehouseLocation,
  wms_product_inventory_profiles: ProductInventoryProfile,
  wms_inventory_lots: InventoryLot,
  wms_asns: Asn,
  wms_receiving_lines: ReceivingLine,
  wms_putaway_tasks: PutawayTask,
  wms_inventory_movements: InventoryMovement,
  wms_inventory_balances: InventoryBalance,
  wms_inventory_reservations: InventoryReservation,
  wms_sales_order_warehouse_assignments: SalesOrderWarehouseAssignment,
}

function toCamelCase(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
}

function toSnakeCase(value: string): string {
  return value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()
}

export function compareWmsCounts(
  expected: WmsManifestCounts,
  baseline: WmsManifestCounts,
  current: WmsManifestCounts,
): Array<{ table: WmsSeedTable; expected: number; actual: number }> {
  return WMS_SEED_TABLES.map((table) => ({
    table,
    expected: expected[table],
    actual: current[table] - baseline[table],
  }))
}

function sampleRowsForTable(plan: WmsDatasetPlan, table: WmsSeedTable, limit: number): SqlRow[] {
  switch (table) {
    case 'wms_warehouses':
      return buildWarehouseRows(plan, 0, limit)
    case 'wms_warehouse_zones':
      return buildZoneRows(plan, 0, limit)
    case 'wms_warehouse_locations':
      return buildLocationRows(plan, 0, limit)
    case 'wms_product_inventory_profiles':
      return buildProfileRows(plan, 0, limit)
    case 'wms_inventory_lots':
      return buildLotRows(plan, 0, limit)
    case 'wms_asns':
      return buildAsnRows(plan, 0, limit)
    case 'wms_receiving_lines':
      return buildReceivingLineRows(plan, 0, limit)
    case 'wms_putaway_tasks':
      return buildPutawayTaskRows(plan, 0, limit)
    case 'wms_inventory_movements':
      return buildMovementRows(plan, 0, limit)
    case 'wms_inventory_balances':
      return buildBalanceRows(plan, 0, limit)
    case 'wms_inventory_reservations':
      return buildReservationRows(plan, 0, limit)
    case 'wms_sales_order_warehouse_assignments':
      return buildAssignmentRows(plan, 0, limit)
  }
}

function unwrapRawCiphertext(rawValue: unknown, isJsonb: boolean): string | null {
  if (typeof rawValue === 'string') {
    if (isJsonb) {
      try {
        const parsed = JSON.parse(rawValue)
        if (typeof parsed === 'string') return parsed
      } catch {
        // already raw string
      }
    }
    return rawValue
  }
  return null
}

function normalizeComparableValue(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return canonicalJson(JSON.parse(trimmed))
      } catch {
        return value
      }
    }
    return value
  }
  if (typeof value === 'object') return canonicalJson(value)
  return String(value)
}

function decryptedFieldMatches(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  const normExpected = normalizeComparableValue(expected)
  const parsedActual =
    typeof actual === 'string' && (normExpected.startsWith('{') || normExpected.startsWith('['))
      ? parseDecryptedFieldValue(actual)
      : actual
  return normExpected === normalizeComparableValue(parsedActual)
}

async function verifyMovementToBalanceSql(
  db: PerfSeedDb,
  scope: SeedScope,
  warehouseIds: readonly string[],
  failures: string[],
): Promise<void> {
  if (warehouseIds.length === 0) return

  type MovementReconcileRow = {
    warehouse_id: string
    location_id: string
    catalog_variant_id: string
    lot_id: string
    serial_number: string
    expected_on_hand: string | number
    stored_on_hand: string | number | null
    stored_reserved: string | number | null
    stored_allocated: string | number | null
    stored_available: string | number | null
    balance_id: string | null
  }

  const result = await sql<MovementReconcileRow>`
    with movement_deltas as (
      select
        warehouse_id,
        location_to_id as location_id,
        catalog_variant_id,
        coalesce(lot_id::text, '') as lot_key,
        coalesce(serial_number, '') as serial_key,
        quantity::numeric as delta
      from wms_inventory_movements
      where organization_id = ${scope.organizationId}
        and tenant_id = ${scope.tenantId}
        and deleted_at is null
        and warehouse_id in (${sql.join([...warehouseIds])})
        and location_to_id is not null
      union all
      select
        warehouse_id,
        location_from_id as location_id,
        catalog_variant_id,
        coalesce(lot_id::text, '') as lot_key,
        coalesce(serial_number, '') as serial_key,
        -quantity::numeric as delta
      from wms_inventory_movements
      where organization_id = ${scope.organizationId}
        and tenant_id = ${scope.tenantId}
        and deleted_at is null
        and warehouse_id in (${sql.join([...warehouseIds])})
        and location_from_id is not null
    ),
    expected_buckets as (
      select
        warehouse_id,
        location_id,
        catalog_variant_id,
        lot_key,
        serial_key,
        sum(delta) as expected_on_hand
      from movement_deltas
      group by warehouse_id, location_id, catalog_variant_id, lot_key, serial_key
      having abs(sum(delta)) > 0.000001
    ),
    stored_buckets as (
      select
        id as balance_id,
        warehouse_id,
        location_id,
        catalog_variant_id,
        coalesce(lot_id::text, '') as lot_key,
        coalesce(serial_number, '') as serial_key,
        quantity_on_hand::numeric as stored_on_hand,
        quantity_reserved::numeric as stored_reserved,
        quantity_allocated::numeric as stored_allocated,
        quantity_available::numeric as stored_available
      from wms_inventory_balances
      where organization_id = ${scope.organizationId}
        and tenant_id = ${scope.tenantId}
        and deleted_at is null
        and warehouse_id in (${sql.join([...warehouseIds])})
    )
    select
      coalesce(e.warehouse_id, s.warehouse_id) as warehouse_id,
      coalesce(e.location_id, s.location_id) as location_id,
      coalesce(e.catalog_variant_id, s.catalog_variant_id) as catalog_variant_id,
      coalesce(e.lot_key, s.lot_key) as lot_id,
      coalesce(e.serial_key, s.serial_key) as serial_number,
      coalesce(e.expected_on_hand, 0) as expected_on_hand,
      s.stored_on_hand,
      s.stored_reserved,
      s.stored_allocated,
      s.stored_available,
      s.balance_id
    from expected_buckets e
    full outer join stored_buckets s
      on s.warehouse_id = e.warehouse_id
     and s.location_id = e.location_id
     and s.catalog_variant_id = e.catalog_variant_id
     and s.lot_key = e.lot_key
     and s.serial_key = e.serial_key
    where s.balance_id is null
       or abs(coalesce(s.stored_on_hand, 0) - coalesce(e.expected_on_hand, 0)) > 0.000001
       or s.stored_available < 0
       or abs(s.stored_available - (s.stored_on_hand - s.stored_reserved - s.stored_allocated)) > 0.000001
    limit 25
  `.execute(db)

  for (const row of result.rows) {
    if (!row.balance_id) {
      failures.push(
        `orphan movement bucket missing balance row: wh=${row.warehouse_id} loc=${row.location_id} var=${row.catalog_variant_id} expectedOnHand=${row.expected_on_hand}`,
      )
    } else if (Number(row.stored_available ?? 0) < 0) {
      failures.push(
        `negative quantity_available on balance ${row.balance_id}: available=${row.stored_available}`,
      )
    } else {
      failures.push(
        `balance on_hand/available drift on ${row.balance_id}: storedOnHand=${row.stored_on_hand} expectedOnHand=${row.expected_on_hand} storedAvailable=${row.stored_available}`,
      )
    }
  }
}

async function verifyReservationToBalanceSqlUnencrypted(
  db: PerfSeedDb,
  scope: SeedScope,
  warehouseIds: readonly string[],
  failures: string[],
): Promise<void> {
  if (warehouseIds.length === 0) return

  type ReservationReconcileRow = {
    balance_id: string | null
    warehouse_id: string
    location_id: string
    catalog_variant_id: string
    expected_reserved: string | number
    expected_allocated: string | number
    stored_reserved: string | number | null
    stored_allocated: string | number | null
  }

  const result = await sql<ReservationReconcileRow>`
    with res_buckets as (
      select
        r.warehouse_id,
        (bucket->>'locationId')::uuid as location_id,
        r.catalog_variant_id,
        coalesce(nullif(bucket->>'lotId', ''), '') as lot_key,
        coalesce(nullif(bucket->>'serialNumber', ''), '') as serial_key,
        case when coalesce(r.metadata->>'allocationState', 'reserved') = 'allocated'
          then 0::numeric else (bucket->>'quantity')::numeric end as res_qty,
        case when coalesce(r.metadata->>'allocationState', 'reserved') = 'allocated'
          then (bucket->>'quantity')::numeric else 0::numeric end as alloc_qty
      from wms_inventory_reservations r,
           lateral jsonb_array_elements(coalesce(r.metadata->'allocatedBuckets', '[]'::jsonb)) as bucket
      where r.organization_id = ${scope.organizationId}
        and r.tenant_id = ${scope.tenantId}
        and r.deleted_at is null
        and r.status = 'active'
        and r.warehouse_id in (${sql.join([...warehouseIds])})
    ),
    expected_res as (
      select
        warehouse_id,
        location_id,
        catalog_variant_id,
        lot_key,
        serial_key,
        sum(res_qty) as expected_reserved,
        sum(alloc_qty) as expected_allocated
      from res_buckets
      group by warehouse_id, location_id, catalog_variant_id, lot_key, serial_key
      having sum(res_qty) > 0.000001 or sum(alloc_qty) > 0.000001
    ),
    stored_buckets as (
      select
        id as balance_id,
        warehouse_id,
        location_id,
        catalog_variant_id,
        coalesce(lot_id::text, '') as lot_key,
        coalesce(serial_number, '') as serial_key,
        quantity_reserved::numeric as stored_reserved,
        quantity_allocated::numeric as stored_allocated
      from wms_inventory_balances
      where organization_id = ${scope.organizationId}
        and tenant_id = ${scope.tenantId}
        and deleted_at is null
        and warehouse_id in (${sql.join([...warehouseIds])})
    )
    select
      s.balance_id,
      coalesce(e.warehouse_id, s.warehouse_id) as warehouse_id,
      coalesce(e.location_id, s.location_id) as location_id,
      coalesce(e.catalog_variant_id, s.catalog_variant_id) as catalog_variant_id,
      coalesce(e.expected_reserved, 0) as expected_reserved,
      coalesce(e.expected_allocated, 0) as expected_allocated,
      s.stored_reserved,
      s.stored_allocated
    from expected_res e
    full outer join stored_buckets s
      on s.warehouse_id = e.warehouse_id
     and s.location_id = e.location_id
     and s.catalog_variant_id = e.catalog_variant_id
     and s.lot_key = e.lot_key
     and s.serial_key = e.serial_key
    where s.balance_id is null
       or abs(coalesce(s.stored_reserved, 0) - coalesce(e.expected_reserved, 0)) > 0.000001
       or abs(coalesce(s.stored_allocated, 0) - coalesce(e.expected_allocated, 0)) > 0.000001
    limit 25
  `.execute(db)

  for (const row of result.rows) {
    if (!row.balance_id) {
      failures.push(
        `orphan reservation bucket missing balance row: wh=${row.warehouse_id} loc=${row.location_id} var=${row.catalog_variant_id} reserved=${row.expected_reserved} allocated=${row.expected_allocated}`,
      )
    } else {
      failures.push(
        `balance reservation drift on ${row.balance_id}: reserved=${row.stored_reserved}/${row.expected_reserved} allocated=${row.stored_allocated}/${row.expected_allocated}`,
      )
    }
  }
}

async function verifyReservationToBalanceChunkedDecrypted(
  db: PerfSeedDb,
  em: EntityManager,
  service: TenantDataEncryptionService | null,
  scope: SeedScope,
  warehouseIds: readonly string[],
  failures: string[],
): Promise<void> {
  if (warehouseIds.length === 0) return

  const expectedReserved = new Map<string, number>()
  const expectedAllocated = new Map<string, number>()
  let offset = 0
  while (true) {
    const chunk = await findWithDecryption(
      em.fork(),
      InventoryReservation,
      {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        status: 'active',
        deletedAt: null,
        warehouse: { $in: [...warehouseIds] },
      },
      { limit: RESERVATION_DECRYPT_CHUNK, offset, orderBy: { id: 'ASC' } },
      { ...scope, encryptionService: service },
    )
    if (chunk.length === 0) break
    for (const res of chunk) {
      const whId = typeof res.warehouse === 'string' ? res.warehouse : res.warehouse?.id
      if (!whId) continue
      const meta =
        res.metadata && typeof res.metadata === 'object' && !Array.isArray(res.metadata)
          ? (res.metadata as Record<string, unknown>)
          : {}
      const allocationState = meta.allocationState === 'allocated' ? 'allocated' : 'reserved'
      const buckets = Array.isArray(meta.allocatedBuckets)
        ? (meta.allocatedBuckets as Array<Record<string, unknown>>)
        : []
      for (const b of buckets) {
        const locId = typeof b.locationId === 'string' ? b.locationId : ''
        if (!locId) continue
        const lotId = typeof b.lotId === 'string' ? b.lotId : ''
        const serial = typeof b.serialNumber === 'string' ? b.serialNumber : ''
        const qty = Number(b.quantity ?? 0)
        const key = `${whId}::${locId}::${res.catalogVariantId}::${lotId}::${serial}`
        if (allocationState === 'allocated') {
          expectedAllocated.set(key, (expectedAllocated.get(key) ?? 0) + qty)
        } else {
          expectedReserved.set(key, (expectedReserved.get(key) ?? 0) + qty)
        }
      }
    }
    offset += chunk.length
    if (chunk.length < RESERVATION_DECRYPT_CHUNK) break
  }

  const seenKeys = new Set<string>()
  let balOffset = 0
  while (true) {
    type BalRow = {
      id: string
      warehouse_id: string
      location_id: string
      catalog_variant_id: string
      lot_id: string | null
      serial_number: string | null
      quantity_reserved: string | number
      quantity_allocated: string | number
    }
    const balResult = await sql<BalRow>`
      select id, warehouse_id, location_id, catalog_variant_id, lot_id, serial_number, quantity_reserved, quantity_allocated
      from wms_inventory_balances
      where organization_id = ${scope.organizationId}
        and tenant_id = ${scope.tenantId}
        and deleted_at is null
        and warehouse_id in (${sql.join([...warehouseIds])})
      order by id asc
      limit ${BALANCE_SCAN_CHUNK}
      offset ${balOffset}
    `.execute(db)

    if (balResult.rows.length === 0) break
    for (const row of balResult.rows) {
      const key = `${row.warehouse_id}::${row.location_id}::${row.catalog_variant_id}::${row.lot_id ?? ''}::${row.serial_number ?? ''}`
      seenKeys.add(key)
      const expRes = expectedReserved.get(key) ?? 0
      const expAlloc = expectedAllocated.get(key) ?? 0
      const actRes = Number(row.quantity_reserved ?? 0)
      const actAlloc = Number(row.quantity_allocated ?? 0)
      if (Math.abs(actRes - expRes) > 0.000001 || Math.abs(actAlloc - expAlloc) > 0.000001) {
        failures.push(
          `encrypted balance reservation drift on ${row.id}: reserved=${actRes}/${expRes} allocated=${actAlloc}/${expAlloc}`,
        )
        if (failures.length >= 25) return
      }
    }
    balOffset += balResult.rows.length
    if (balResult.rows.length < BALANCE_SCAN_CHUNK) break
  }

  for (const [key, qty] of expectedReserved.entries()) {
    if (qty > 0.000001 && !seenKeys.has(key)) {
      failures.push(`orphan encrypted reservation bucket (reserved=${qty}) missing balance row: ${key}`)
      if (failures.length >= 25) return
    }
  }
  for (const [key, qty] of expectedAllocated.entries()) {
    if (qty > 0.000001 && !seenKeys.has(key)) {
      failures.push(`orphan encrypted reservation bucket (allocated=${qty}) missing balance row: ${key}`)
      if (failures.length >= 25) return
    }
  }
}

async function verifyEncryptionRoundTrip(input: {
  plan: WmsDatasetPlan
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  schema?: TableSchemaInfo | null
  failures: string[]
}): Promise<number> {
  if (!isTenantDataEncryptionEnabled()) return 0
  if (!input.service || typeof input.service.getEncryptedFieldNames !== 'function') {
    input.failures.push('tenant data encryption is enabled but TenantDataEncryptionService is unavailable for verification')
    return 0
  }

  let checkedRows = 0
  for (const table of WMS_SEED_TABLES) {
    const entityId = WMS_ENTITY_ID_BY_TABLE[table]
    const mappedFields = await input.service.getEncryptedFieldNames(
      entityId,
      input.plan.scope.tenantId,
      input.plan.scope.organizationId,
      { ignoreRuntimeHealth: true, em: input.em },
    )
    if (mappedFields.length === 0) continue

    const expectedRows = sampleRowsForTable(input.plan, table, ENCRYPTION_SAMPLE_LIMIT)
    if (expectedRows.length === 0) continue
    const ids = expectedRows.map((row) => String(row.id))
    const rawRows = await selectRowsByIds(input.db, table, input.plan.scope, ids, {
      schema: input.schema,
      hasDeletedAt: true,
    })
    const rawById = new Map(rawRows.map((row) => [String(row.id), row]))
    const jsonbColumns = input.schema?.jsonbColumns.get(table) ?? WMS_STATIC_JSONB_COLUMNS[table]
    const snakeColumns = mappedFields.map(toSnakeCase)

    for (const expected of expectedRows) {
      const id = String(expected.id)
      const raw = rawById.get(id)
      if (!raw) {
        input.failures.push(`${table}[${id}]: missing row during encryption check`)
        continue
      }
      for (const col of snakeColumns) {
        const plain = expected[col]
        if (plain == null || plain === '') continue
        const candidate = unwrapRawCiphertext(raw[col], jsonbColumns.has(col))
        if (!candidate || !isEncryptedPayloadShape(candidate)) {
          input.failures.push(`${table}[${id}].${col}: raw database value is not encrypted`)
        }
      }
    }

    const decryptedEntities = await findWithDecryption(
      input.em.fork(),
      ENTITY_CLASS_BY_TABLE[table],
      {
        id: { $in: ids },
        tenantId: input.plan.scope.tenantId,
        organizationId: input.plan.scope.organizationId,
        deletedAt: null,
      },
      undefined,
      { ...input.plan.scope, encryptionService: input.service },
    )
    const decryptedById = new Map(
      decryptedEntities.map((entity) => [String((entity as { id: string }).id), entity as Record<string, unknown>]),
    )

    for (const expected of expectedRows) {
      const id = String(expected.id)
      const decrypted = decryptedById.get(id)
      if (!decrypted) {
        input.failures.push(`${table}[${id}]: missing row during findWithDecryption round-trip`)
        continue
      }
      checkedRows += 1
      for (const col of snakeColumns) {
        const prop = toCamelCase(col)
        if (!decryptedFieldMatches(expected[col], decrypted[prop])) {
          input.failures.push(`${table}[${id}].${col}: decrypted value does not match generated plaintext`)
        }
      }
    }
  }
  return checkedRows
}

export async function verifyWmsSeed(input: {
  plan: WmsDatasetPlan
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  expected: WmsManifestCounts
  baseline: WmsManifestCounts
  schema?: TableSchemaInfo | null
}): Promise<WmsVerifyResult> {
  const failures: string[] = []
  const { plan, db, em, service, expected, baseline, schema } = input

  // 1. Scoped count parity across all 12 tables
  const current = await captureWmsTableCounts(db, plan.scope, schema)
  const comparisons = compareWmsCounts(expected, baseline, current)
  for (const item of comparisons) {
    if (item.actual !== item.expected) {
      failures.push(`${item.table}: expected +${item.expected} seeded rows, found +${item.actual}`)
    }
  }

  // 2. Bidirectional SQL reconciliation (no orphan buckets, bounded memory)
  const seededWarehouseIds = plan.warehouses.map((w) => w.id)
  let reservationMetadataEncrypted = false
  let serialNumberEncrypted = false
  if (isTenantDataEncryptionEnabled() && service && typeof service.getEncryptedFieldNames === 'function') {
    const [resFields, balFields, movFields] = await Promise.all([
      service.getEncryptedFieldNames(
        WMS_ENTITY_ID_BY_TABLE.wms_inventory_reservations,
        plan.scope.tenantId,
        plan.scope.organizationId,
        { ignoreRuntimeHealth: true, em },
      ),
      service.getEncryptedFieldNames(
        WMS_ENTITY_ID_BY_TABLE.wms_inventory_balances,
        plan.scope.tenantId,
        plan.scope.organizationId,
        { ignoreRuntimeHealth: true, em },
      ),
      service.getEncryptedFieldNames(
        WMS_ENTITY_ID_BY_TABLE.wms_inventory_movements,
        plan.scope.tenantId,
        plan.scope.organizationId,
        { ignoreRuntimeHealth: true, em },
      ),
    ])
    reservationMetadataEncrypted = resFields.map(toSnakeCase).includes('metadata')
    serialNumberEncrypted =
      balFields.map(toSnakeCase).includes('serial_number')
      || movFields.map(toSnakeCase).includes('serial_number')
  }

  // Note: when serial_number is encrypted at rest with per-row IVs, raw SQL equality joins on serial_number
  // cannot match ciphertexts; verifyBalances (via findWithDecryption) handles decrypted serial parity below.
  if (!serialNumberEncrypted) {
    await verifyMovementToBalanceSql(db, plan.scope, seededWarehouseIds, failures)
  }

  if (reservationMetadataEncrypted) {
    if (!serialNumberEncrypted) {
      await verifyReservationToBalanceChunkedDecrypted(db, em, service, plan.scope, seededWarehouseIds, failures)
    }
  } else if (!serialNumberEncrypted) {
    await verifyReservationToBalanceSqlUnencrypted(db, plan.scope, seededWarehouseIds, failures)
  }

  // 3. Direct verifyBalances() call: full per-warehouse when MAX movements in any single warehouse <= 25,000
  // (covers XS/S full-warehouse and switches M/L hot warehouses to bounded sampled-variants mode).
  const activeWhIds = plan.activeWarehouseIndices.map((idx) => plan.warehouses[idx].id)
  const movementCountByWh = new Map<number, number>()
  for (let i = 0; i < plan.movements.length; i += 1) {
    const whIdx = plan.movements.warehouseIndex[i]
    movementCountByWh.set(whIdx, (movementCountByWh.get(whIdx) ?? 0) + 1)
  }
  let maxMovementsInAnyWarehouse = 0
  for (const count of movementCountByWh.values()) {
    if (count > maxMovementsInAnyWarehouse) maxMovementsInAnyWarehouse = count
  }
  const useFullWarehouses = maxMovementsInAnyWarehouse <= FULL_RECONCILER_MOVEMENT_THRESHOLD
  let reconcilerChecks = 0

  if (useFullWarehouses) {
    for (const warehouseId of activeWhIds) {
      reconcilerChecks += 1
      const drift = await verifyBalances(em.fork(), plan.scope, { warehouseId })
      if (drift.length > 0) {
        failures.push(`verifyBalances(${warehouseId}) reported ${drift.length} drift row(s)`)
      }
    }
  } else {
    const sampleStep = Math.max(1, Math.floor(plan.variants.length / SAMPLED_VARIANT_RECONCILE_LIMIT))
    const sampledVariants = plan.variants
      .filter((_, idx) => idx % sampleStep === 0)
      .slice(0, SAMPLED_VARIANT_RECONCILE_LIMIT)
    for (let i = 0; i < sampledVariants.length; i += 1) {
      const warehouseId = activeWhIds[i % activeWhIds.length]
      const catalogVariantId = sampledVariants[i].variantId
      reconcilerChecks += 1
      const drift = await verifyBalances(em.fork(), plan.scope, { warehouseId, catalogVariantId })
      if (drift.length > 0) {
        failures.push(
          `verifyBalances(${warehouseId}, variant=${catalogVariantId}) reported ${drift.length} drift row(s)`,
        )
      }
    }
  }

  // 4. Encryption round-trip check
  const encryptedRows = await verifyEncryptionRoundTrip({
    plan,
    db,
    em,
    service,
    schema,
    failures,
  })

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: comparisons.length,
      reconciliationMode: useFullWarehouses ? 'full-warehouses' : 'sampled-variants',
      reconcilerChecks,
      encryptedRows,
    },
  }
}
