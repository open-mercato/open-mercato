import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  Asn,
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
} from '../data/entities'
<<<<<<< HEAD
import { evaluateLowStock, isBalanceLocationReservable } from './inventoryPolicy'
=======
import { evaluateLowStock, isBalanceReservable, NON_RESERVABLE_LOCATION_TYPES } from './inventoryPolicy'
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
import { addUtcDays, EXPIRING_SOON_DAYS, startOfUtcDay } from './expiry'

const AGING_RESERVATION_DAYS = 7
const TREND_DAYS = 7
const MONTHLY_TREND_MONTHS = 6
const ACTIVITY_LIMIT = 10
const EXPIRY_CARD_LIMIT = 5
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type OperationalDashboardScope = {
  organizationId: string
  tenantId: string
  warehouseId?: string | null
}

export type OperationalDashboardKpiId =
  | 'lowStock'
  | 'reorderCritical'
  | 'expiringSoon'
  | 'pastDue'
  | 'agingReservations'
  | 'todaysMoves'

export type OperationalDashboardKpi = {
  id: OperationalDashboardKpiId
  count: number
  deltaSinceYesterday: number | null
  sparkline: number[]
}

export type OperationalDashboardTrendPoint = {
  month: string
  monthStart?: string
  receive: number
  allocate: number
}

export type OperationalDashboardActivityRow = {
  id: string
  movementType: string
  quantity: number
  variantSku: string | null
  variantId: string
  referenceType: string | null
  referenceId: string | null
  /** Human-readable reference (e.g. ASN reference number) — never the idempotency UUID. */
  referenceLabel: string | null
  reason: string | null
  reasonCode: string | null
  /** Movement metadata `source` (e.g. `asn_receive`) for activity label recovery. */
  source: string | null
  locationLabel: string
  performedAt: string
}

export type OperationalDashboardExpiryLotRow = {
  id: string
  lotNumber: string
  sku: string
  catalogVariantId: string
  expiresAt: string
  availableQuantity: number
  status: string
  updatedAt: string | null
  category: 'expiringSoon' | 'pastDue'
}

export type OperationalDashboardPayload = {
  lastUpdatedAt: string
  warehouseId: string | null
  kpis: OperationalDashboardKpi[]
  expiryLots: OperationalDashboardExpiryLotRow[]
  monthlyTrends: OperationalDashboardTrendPoint[]
  recentActivity: OperationalDashboardActivityRow[]
}

export class OperationalDashboardWarehouseNotFoundError extends Error {
  readonly warehouseId: string

  constructor(warehouseId: string) {
    super(`Warehouse ${warehouseId} not found`)
    this.name = 'OperationalDashboardWarehouseNotFoundError'
    this.warehouseId = warehouseId
  }
}

type DecryptionScope = {
  tenantId: string
  organizationId: string
}

type DailyCountRow = {
  day: Date | string
  count: string | number
}

type MonthlyTrendRow = {
  month_start: Date | string
  type: string
  count: string | number
}

export function toOperationalDashboardNumber(value: string | number | null | undefined): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim().length > 0) return Number(value)
  return 0
}

export { addUtcDays, startOfUtcDay } from './expiry'

function formatMonthBucketKey(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

function formatEnglishMonthShort(date: Date): string {
  return date.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
}

export function buildMonthlyMovementTrends(
  rows: ReadonlyArray<{ month_start: Date | string; type: string; count: string | number }>,
  now: Date,
  months = MONTHLY_TREND_MONTHS,
): OperationalDashboardTrendPoint[] {
  const monthlyTrendMap = new Map<
    string,
    { month: string; monthStart: string; receive: number; allocate: number }
  >()
  for (let index = 0; index < months; index += 1) {
    const monthDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1 - index), 1),
    )
    monthlyTrendMap.set(formatMonthBucketKey(monthDate), {
      month: formatEnglishMonthShort(monthDate),
      monthStart: monthDate.toISOString(),
      receive: 0,
      allocate: 0,
    })
  }

  for (const row of rows) {
    const monthDate = row.month_start instanceof Date ? row.month_start : new Date(row.month_start)
    if (Number.isNaN(monthDate.getTime())) continue
    const key = formatMonthBucketKey(monthDate)
    const bucket = monthlyTrendMap.get(key)
    if (!bucket) continue
    if (row.type === 'receipt' || row.type === 'return_receive') {
      bucket.receive += toOperationalDashboardNumber(row.count)
    }
    if (row.type === 'pick' || row.type === 'pack') {
      bucket.allocate += toOperationalDashboardNumber(row.count)
    }
  }

  return Array.from(monthlyTrendMap.values())
}

export function buildDailyBuckets(days: number, now: Date): Date[] {
  const today = startOfUtcDay(now)
  const buckets: Date[] = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    buckets.push(addUtcDays(today, -offset))
  }
  return buckets
}

export function mapDailyCountsToSparkline(
  dayBuckets: Date[],
  rows: Array<{ day: Date | string; count: string | number }>,
): number[] {
  const counts = new Map<number, number>()
  for (const bucket of dayBuckets) {
    counts.set(bucket.getTime(), 0)
  }
  for (const row of rows) {
    const day = startOfUtcDay(row.day instanceof Date ? row.day : new Date(row.day)).getTime()
    if (counts.has(day)) {
      counts.set(day, toOperationalDashboardNumber(row.count))
    }
  }
  return dayBuckets.map((bucket) => counts.get(bucket.getTime()) ?? 0)
}

export function resolveLotAvailableQuantity(
  lotId: string,
  balances: InventoryBalance[],
  warehouseId?: string | null,
): number {
  let total = 0
  for (const balance of balances) {
    if (balance.lot?.id !== lotId) continue
    if (warehouseId && balance.warehouse.id !== warehouseId) continue
    const available =
      toOperationalDashboardNumber(balance.quantityOnHand)
      - toOperationalDashboardNumber(balance.quantityReserved)
      - toOperationalDashboardNumber(balance.quantityAllocated)
    if (available > 0) total += available
  }
  return total
}

export function buildExpiryLotRows(
  expiringSoonLots: InventoryLot[],
  pastDueLots: InventoryLot[],
  balances: InventoryBalance[],
  warehouseId?: string | null,
  limit = EXPIRY_CARD_LIMIT,
): OperationalDashboardExpiryLotRow[] {
  const expiringRows = expiringSoonLots
    .map((lot) => ({
      lot,
      availableQuantity: resolveLotAvailableQuantity(lot.id, balances, warehouseId),
    }))
    .filter(({ availableQuantity }) => availableQuantity > 0)
    .sort((left, right) => {
      const leftTime = left.lot.expiresAt?.getTime() ?? 0
      const rightTime = right.lot.expiresAt?.getTime() ?? 0
      return leftTime - rightTime
    })
    .slice(0, limit)
    .map(({ lot, availableQuantity }) => ({
      id: lot.id,
      lotNumber: lot.lotNumber,
      sku: lot.sku,
      catalogVariantId: lot.catalogVariantId,
      expiresAt: lot.expiresAt!.toISOString(),
      availableQuantity,
      status: lot.status,
      updatedAt: lot.updatedAt?.toISOString() ?? null,
      category: 'expiringSoon' as const,
    }))

  const pastDueRows = pastDueLots
    .map((lot) => ({
      lot,
      availableQuantity: resolveLotAvailableQuantity(lot.id, balances, warehouseId),
    }))
    .filter(({ availableQuantity }) => availableQuantity > 0)
    .sort((left, right) => {
      const leftTime = left.lot.expiresAt?.getTime() ?? 0
      const rightTime = right.lot.expiresAt?.getTime() ?? 0
      return leftTime - rightTime
    })
    .slice(0, limit)
    .map(({ lot, availableQuantity }) => ({
      id: lot.id,
      lotNumber: lot.lotNumber,
      sku: lot.sku,
      catalogVariantId: lot.catalogVariantId,
      expiresAt: lot.expiresAt!.toISOString(),
      availableQuantity,
      status: lot.status,
      updatedAt: lot.updatedAt?.toISOString() ?? null,
      category: 'pastDue' as const,
    }))

  return [...expiringRows, ...pastDueRows]
}

export function resolveEffectiveProfilesByVariant(
  profiles: ProductInventoryProfile[],
  variantIdsByProduct: Map<string, string[]> = new Map(),
): Map<string, ProductInventoryProfile> {
  const effective = new Map<string, ProductInventoryProfile>()
  for (const profile of profiles) {
    const variantId = profile.catalogVariantId
    if (variantId && !effective.has(variantId)) effective.set(variantId, profile)
  }
  for (const profile of profiles) {
    if (profile.catalogVariantId) continue
    for (const variantId of variantIdsByProduct.get(profile.catalogProductId) ?? []) {
      if (!effective.has(variantId)) effective.set(variantId, profile)
    }
  }
  return effective
}

export function computeLowStockCounts(
  profiles: ProductInventoryProfile[],
  balances: InventoryBalance[],
  warehouseId?: string | null,
  variantIdsByProduct?: Map<string, string[]>,
): { lowStockCount: number; reorderCriticalCount: number } {
  const availableByVariantWarehouse = new Map<string, number>()
  const now = new Date()
  for (const balance of balances) {
    const available = isBalanceReservable(balance, now)
      ? toOperationalDashboardNumber(balance.quantityOnHand)
        - toOperationalDashboardNumber(balance.quantityReserved)
        - toOperationalDashboardNumber(balance.quantityAllocated)
      : 0
    const key = `${balance.catalogVariantId}::${balance.warehouse.id}`
    availableByVariantWarehouse.set(key, (availableByVariantWarehouse.get(key) ?? 0) + available)
  }

  let lowStockCount = 0
  let reorderCriticalCount = 0
  const seenLowStockKeys = new Set<string>()
  const warehouseIds = warehouseId
    ? [warehouseId]
    : Array.from(new Set(balances.map((balance) => balance.warehouse.id)))

  for (const [variantId, profile] of resolveEffectiveProfilesByVariant(profiles, variantIdsByProduct)) {
    const reorderPoint = toOperationalDashboardNumber(profile.reorderPoint)
    const safetyStock = toOperationalDashboardNumber(profile.safetyStock)
    if (reorderPoint <= 0 && safetyStock <= 0) continue

    for (const scopedWarehouseId of warehouseIds) {
      const key = `${variantId}::${scopedWarehouseId}`
      const available = availableByVariantWarehouse.get(key)
      if (available === undefined) continue
      const evaluation = evaluateLowStock(
        { reorderPoint: profile.reorderPoint, safetyStock: profile.safetyStock },
        available,
      )
      const isReorderCritical = safetyStock > 0 && available <= safetyStock
      if (!evaluation && !isReorderCritical) continue
      if (seenLowStockKeys.has(key)) continue
      seenLowStockKeys.add(key)
      if (evaluation) lowStockCount += 1
      if (isReorderCritical) reorderCriticalCount += 1
    }
  }

  return { lowStockCount, reorderCriticalCount }
}

function resolveWarehouseLabel(
  warehouse: Warehouse | undefined,
  warehouseId: string,
): string {
  return warehouse?.code?.trim() || warehouse?.name?.trim() || warehouseId
}

function resolveLocationLabel(
  warehouseLabel: string,
  fromCode?: string | null,
  toCode?: string | null,
): string {
  if (fromCode && toCode) return `${fromCode} → ${toCode}`
  if (toCode) return `${warehouseLabel} · ${toCode}`
  if (fromCode) return `${warehouseLabel} · ${fromCode}`
  return warehouseLabel
}

function resolveDecryptionScope(scope: OperationalDashboardScope): DecryptionScope {
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function appendWarehouseFilter(
  sql: string,
  params: unknown[],
  warehouseId?: string | null,
): string {
  if (!warehouseId) return sql
  params.push(warehouseId)
  return `${sql} and warehouse_id = ?`
}

async function loadVariantSkus(
  em: EntityManager,
  scope: OperationalDashboardScope,
  variantIds: string[],
): Promise<Map<string, string>> {
  if (variantIds.length === 0) return new Map()
  const rows = await em.getConnection().execute<Array<{ id: string; sku: string | null }>>(
    `select id, sku from catalog_product_variants
     where organization_id = ? and tenant_id = ? and id in (${variantIds.map(() => '?').join(', ')})
     and deleted_at is null`,
    [scope.organizationId, scope.tenantId, ...variantIds],
  )
  const map = new Map<string, string>()
  for (const row of rows) {
    if (row.id && row.sku) map.set(row.id, row.sku)
  }
  return map
}

function readMovementMetadataRecord(
  metadata: InventoryMovement['metadata'],
): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  return metadata as Record<string, unknown>
}

export function extractActivityMovementSource(
  metadata: InventoryMovement['metadata'],
): string | null {
  const record = readMovementMetadataRecord(metadata)
  const source = record?.source
  return typeof source === 'string' && source.trim() ? source.trim() : null
}

export function extractActivityAsnId(metadata: InventoryMovement['metadata']): string | null {
  const record = readMovementMetadataRecord(metadata)
  const asnId = record?.asnId
  if (typeof asnId !== 'string') return null
  const trimmed = asnId.trim()
  return UUID_PATTERN.test(trimmed) ? trimmed : null
}

export function extractActivityAsnReferenceNumber(
  metadata: InventoryMovement['metadata'],
): string | null {
  const record = readMovementMetadataRecord(metadata)
  const value = record?.asnReferenceNumber
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

async function loadAsnReferenceNumbers(
  em: EntityManager,
  scope: OperationalDashboardScope,
  asnIds: string[],
): Promise<Map<string, string>> {
  if (asnIds.length === 0) return new Map()
  const decryptionScope = resolveDecryptionScope(scope)
  const asns = await findWithDecryption(
    em,
    Asn,
    {
      id: { $in: asnIds },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    decryptionScope,
  )
  const map = new Map<string, string>()
  for (const asn of asns) {
    const label = asn.referenceNumber?.trim()
    if (label) map.set(asn.id, label)
  }
  return map
}

async function loadVariantIdsForProductLevelProfiles(
  em: EntityManager,
  scope: OperationalDashboardScope,
<<<<<<< HEAD
  profiles: ProductInventoryProfile[],
): Promise<Map<string, string[]>> {
  const productIds = Array.from(
    new Set(
      profiles
        .filter((profile) => !profile.catalogVariantId && profile.catalogProductId)
        .map((profile) => profile.catalogProductId),
    ),
  )
  if (productIds.length === 0) return new Map()
  const rows = await em.getConnection().execute<Array<{ id: string; product_id: string }>>(
    `select id, product_id from catalog_product_variants
     where organization_id = ? and tenant_id = ? and product_id in (${productIds.map(() => '?').join(', ')})
     and is_active = true and deleted_at is null`,
    [scope.organizationId, scope.tenantId, ...productIds],
  )
  const map = new Map<string, string[]>()
  for (const row of rows) {
    if (!row.id || !row.product_id) continue
    const variantIds = map.get(row.product_id) ?? []
    variantIds.push(row.id)
    map.set(row.product_id, variantIds)
=======
  agingCutoff: Date,
): Promise<number> {
  const params: unknown[] = [scope.organizationId, scope.tenantId, agingCutoff]
  let sql = `
    select count(*)::int as count
    from wms_inventory_reservations
    where organization_id = ?
      and tenant_id = ?
      and deleted_at is null
      and status = 'active'
      and created_at <= ?
  `
  sql = appendWarehouseFilter(sql, params, scope.warehouseId)
  const rows = await em.getConnection().execute<Array<{ count: string | number }>>(sql, params)
  return toOperationalDashboardNumber(rows[0]?.count)
}

async function loadLowStockCounts(
  em: EntityManager,
  scope: OperationalDashboardScope,
  now: Date,
): Promise<{ lowStockCount: number; reorderCriticalCount: number }> {
  const nonReservableTypes = Array.from(NON_RESERVABLE_LOCATION_TYPES)
  const nonReservablePlaceholders = nonReservableTypes.map(() => '?').join(', ')
  const params: unknown[] = [
    ...nonReservableTypes,
    now,
    scope.organizationId,
    scope.tenantId,
  ]
  let warehouseClause = ''
  if (scope.warehouseId) {
    warehouseClause = 'and b.warehouse_id = ?'
    params.push(scope.warehouseId)
  }
  params.push(
    scope.organizationId,
    scope.tenantId,
    scope.organizationId,
    scope.tenantId,
    scope.organizationId,
    scope.tenantId,
  )

  const sql = `
    select
      count(*) filter (
        where availability.available <= coalesce(
          case when vp.id is not null then vp.reorder_point else pp.reorder_point end,
          0
        )
      )::int as low_stock_count,
      count(*) filter (
        where coalesce(
          case when vp.id is not null then vp.safety_stock else pp.safety_stock end,
          0
        ) > 0
          and availability.available <= coalesce(
            case when vp.id is not null then vp.safety_stock else pp.safety_stock end,
            0
          )
      )::int as reorder_critical_count
    from (
      select
        b.catalog_variant_id,
        b.warehouse_id,
        sum(
          case when l.type in (${nonReservablePlaceholders})
            or l.deleted_at is not null
            or w.is_active is false
            or w.deleted_at is not null
            or (
              b.lot_id is not null and (
                lot.status is distinct from 'available'
                or lot.deleted_at is not null
                or lot.expires_at <= ?
              )
            ) then 0
          else
            coalesce(b.quantity_on_hand, 0)
            - coalesce(b.quantity_reserved, 0)
            - coalesce(b.quantity_allocated, 0)
          end
        ) as available
      from wms_inventory_balances b
      left join wms_warehouse_locations l
        on l.id = b.location_id
       and l.organization_id = b.organization_id
       and l.tenant_id = b.tenant_id
      left join wms_warehouses w
        on w.id = b.warehouse_id
       and w.organization_id = b.organization_id
       and w.tenant_id = b.tenant_id
      left join wms_inventory_lots lot
        on lot.id = b.lot_id
       and lot.organization_id = b.organization_id
       and lot.tenant_id = b.tenant_id
      where b.organization_id = ?
        and b.tenant_id = ?
        and b.deleted_at is null
        ${warehouseClause}
      group by b.catalog_variant_id, b.warehouse_id
    ) availability
    left join wms_product_inventory_profiles vp
      on vp.organization_id = ?
     and vp.tenant_id = ?
     and vp.deleted_at is null
     and vp.catalog_variant_id = availability.catalog_variant_id
    left join catalog_product_variants v
      on v.id = availability.catalog_variant_id
     and v.organization_id = ?
     and v.tenant_id = ?
     and v.is_active = true
     and v.deleted_at is null
    left join wms_product_inventory_profiles pp
      on pp.organization_id = ?
     and pp.tenant_id = ?
     and pp.deleted_at is null
     and pp.catalog_variant_id is null
     and pp.catalog_product_id = v.product_id
    where (vp.id is not null or pp.id is not null)
      and (
        coalesce(case when vp.id is not null then vp.reorder_point else pp.reorder_point end, 0) > 0
        or coalesce(case when vp.id is not null then vp.safety_stock else pp.safety_stock end, 0) > 0
      )
  `

  const rows = await em.getConnection().execute<LowStockCountRow[]>(sql, params)
  return {
    lowStockCount: toOperationalDashboardNumber(rows[0]?.low_stock_count),
    reorderCriticalCount: toOperationalDashboardNumber(rows[0]?.reorder_critical_count),
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
  }
  return map
}

async function countMovementsBetween(
  em: EntityManager,
  scope: OperationalDashboardScope,
  start: Date,
  end: Date,
  options?: { types?: string[]; quantitySign?: 'negative' },
): Promise<number> {
  const params: unknown[] = [scope.organizationId, scope.tenantId, start, end]
  let sql = `
    select count(*)::int as count
    from wms_inventory_movements
    where organization_id = ? and tenant_id = ? and deleted_at is null
      and performed_at >= ? and performed_at < ?
  `
  sql = appendWarehouseFilter(sql, params, scope.warehouseId)
  if (options?.types?.length) {
    sql += ` and type in (${options.types.map(() => '?').join(', ')})`
    params.push(...options.types)
  }
  if (options?.quantitySign === 'negative') {
    sql += ' and quantity < 0'
  }
  const rows = await em.getConnection().execute<Array<{ count: string | number }>>(sql, params)
  return toOperationalDashboardNumber(rows[0]?.count)
}

async function loadMovementDailyCounts(
  em: EntityManager,
  scope: OperationalDashboardScope,
  start: Date,
  options?: { types?: string[]; quantitySign?: 'negative' },
): Promise<DailyCountRow[]> {
  const params: unknown[] = [scope.organizationId, scope.tenantId, start]
  let sql = `
    select date_trunc('day', performed_at, 'UTC') as day, count(*)::int as count
    from wms_inventory_movements
    where organization_id = ? and tenant_id = ? and deleted_at is null
      and performed_at >= ?
  `
  sql = appendWarehouseFilter(sql, params, scope.warehouseId)
  if (options?.types?.length) {
    sql += ` and type in (${options.types.map(() => '?').join(', ')})`
    params.push(...options.types)
  }
  if (options?.quantitySign === 'negative') {
    sql += ' and quantity < 0'
  }
  sql += ' group by 1 order by 1'
  return em.getConnection().execute<DailyCountRow[]>(sql, params)
}

async function loadMonthlyMovementTrends(
  em: EntityManager,
  scope: OperationalDashboardScope,
  monthlyStart: Date,
  now: Date,
): Promise<OperationalDashboardTrendPoint[]> {
  const params: unknown[] = [scope.organizationId, scope.tenantId, monthlyStart]
  let sql = `
    select date_trunc('month', performed_at, 'UTC') as month_start, type, count(*)::int as count
    from wms_inventory_movements
    where organization_id = ? and tenant_id = ? and deleted_at is null
      and performed_at >= ?
  `
  sql = appendWarehouseFilter(sql, params, scope.warehouseId)
  sql += ' group by 1, 2 order by 1'

  const rows = await em.getConnection().execute<MonthlyTrendRow[]>(sql, params)
  return buildMonthlyMovementTrends(rows, now)
}

async function loadExpiringSoonDailyCounts(
  em: EntityManager,
  scope: OperationalDashboardScope,
  dayBuckets: Date[],
): Promise<DailyCountRow[]> {
  if (dayBuckets.length === 0) return []
  const trendStart = dayBuckets[0]!
  const trendEnd = dayBuckets[dayBuckets.length - 1]!
  const params: unknown[] = [
    trendStart,
    trendEnd,
    scope.organizationId,
    scope.tenantId,
  ]
  let sql = `
    select bucket.day as day, count(distinct l.id)::int as count
    from (
      select generate_series(?::timestamptz, ?::timestamptz, interval '24 hours') as day
    ) bucket
    join wms_inventory_lots l
      on l.organization_id = ?
     and l.tenant_id = ?
     and l.deleted_at is null
     and l.status = 'available'
     and l.expires_at is not null
     and l.expires_at >= bucket.day
     and l.expires_at <= bucket.day + interval '${EXPIRING_SOON_DAYS * 24} hours'
    join wms_inventory_balances b
      on b.lot_id = l.id
     and b.organization_id = l.organization_id
     and b.tenant_id = l.tenant_id
     and b.deleted_at is null
     and (
       coalesce(b.quantity_on_hand, 0)
       - coalesce(b.quantity_reserved, 0)
       - coalesce(b.quantity_allocated, 0)
     ) > 0
  `
  if (scope.warehouseId) {
    sql += ' and b.warehouse_id = ?'
    params.push(scope.warehouseId)
  }
  sql += ' group by bucket.day order by bucket.day'
  return em.getConnection().execute<DailyCountRow[]>(sql, params)
}

async function loadPastDueLotCount(
  em: EntityManager,
  scope: OperationalDashboardScope,
  todayStart: Date,
): Promise<number> {
  const params: unknown[] = [scope.organizationId, scope.tenantId, todayStart]
  let sql = `
    select count(distinct l.id)::int as count
    from wms_inventory_lots l
    join wms_inventory_balances b
      on b.lot_id = l.id
     and b.organization_id = l.organization_id
     and b.tenant_id = l.tenant_id
     and b.deleted_at is null
     and (
       coalesce(b.quantity_on_hand, 0)
       - coalesce(b.quantity_reserved, 0)
       - coalesce(b.quantity_allocated, 0)
     ) > 0
    where l.organization_id = ?
      and l.tenant_id = ?
      and l.deleted_at is null
      and l.status = 'available'
      and l.expires_at is not null
      and l.expires_at < ?
  `
  if (scope.warehouseId) {
    sql += ' and b.warehouse_id = ?'
    params.push(scope.warehouseId)
  }
  const rows = await em.getConnection().execute<Array<{ count: string | number }>>(sql, params)
  return toOperationalDashboardNumber(rows[0]?.count)
}

async function loadExpiringSoonLotCount(
  em: EntityManager,
  scope: OperationalDashboardScope,
  todayStart: Date,
  expiringCutoff: Date,
): Promise<number> {
  const params: unknown[] = [scope.organizationId, scope.tenantId, todayStart, expiringCutoff]
  let sql = `
    select count(distinct l.id)::int as count
    from wms_inventory_lots l
    join wms_inventory_balances b
      on b.lot_id = l.id
     and b.organization_id = l.organization_id
     and b.tenant_id = l.tenant_id
     and b.deleted_at is null
     and (
       coalesce(b.quantity_on_hand, 0)
       - coalesce(b.quantity_reserved, 0)
       - coalesce(b.quantity_allocated, 0)
     ) > 0
    where l.organization_id = ?
      and l.tenant_id = ?
      and l.deleted_at is null
      and l.status = 'available'
      and l.expires_at is not null
      and l.expires_at >= ?
      and l.expires_at <= ?
  `
  if (scope.warehouseId) {
    sql += ' and b.warehouse_id = ?'
    params.push(scope.warehouseId)
  }
  const rows = await em.getConnection().execute<Array<{ count: string | number }>>(sql, params)
  return toOperationalDashboardNumber(rows[0]?.count)
}

function deriveExpiryCardLots(
  balances: InventoryBalance[],
  category: OperationalDashboardExpiryLotRow['category'],
  todayStart: Date,
  expiringCutoff: Date,
  scope: Pick<OperationalDashboardScope, 'tenantId' | 'organizationId' | 'warehouseId'>,
  limit = EXPIRY_CARD_LIMIT,
): InventoryLot[] {
  const lotsById = new Map<string, InventoryLot>()
  const balancesByLotId = new Map<string, InventoryBalance[]>()
  for (const balance of balances) {
    const lot = balance.lot
    if (!lot) continue
    if (lot.tenantId !== scope.tenantId || lot.organizationId !== scope.organizationId) continue
    if (!lotsById.has(lot.id)) lotsById.set(lot.id, lot)
    const lotBalances = balancesByLotId.get(lot.id)
    if (lotBalances) lotBalances.push(balance)
    else balancesByLotId.set(lot.id, [balance])
  }

  const todayStartMs = todayStart.getTime()
  const expiringCutoffMs = expiringCutoff.getTime()
  const candidates = Array.from(lotsById.values()).filter((lot) => {
    if (lot.deletedAt) return false
    if (lot.status !== 'available') return false
    if (!lot.expiresAt) return false
    const expiresAtMs = lot.expiresAt.getTime()
    return category === 'expiringSoon'
      ? expiresAtMs >= todayStartMs && expiresAtMs <= expiringCutoffMs
      : expiresAtMs < todayStartMs
  })

  return candidates
    .map((lot) => ({
      lot,
      availableQuantity: resolveLotAvailableQuantity(lot.id, balancesByLotId.get(lot.id) ?? [], scope.warehouseId),
    }))
    .filter(({ availableQuantity }) => availableQuantity > 0)
    .sort((left, right) => {
      const leftTime = left.lot.expiresAt!.getTime()
      const rightTime = right.lot.expiresAt!.getTime()
      if (leftTime !== rightTime) return leftTime - rightTime
      return left.lot.id < right.lot.id ? -1 : left.lot.id > right.lot.id ? 1 : 0
    })
    .slice(0, limit)
    .map(({ lot }) => lot)
}

async function loadPastDueDailyCounts(
  em: EntityManager,
  scope: OperationalDashboardScope,
  dayBuckets: Date[],
): Promise<DailyCountRow[]> {
  if (dayBuckets.length === 0) return []
  const params: unknown[] = [
    dayBuckets[0]!,
    dayBuckets[dayBuckets.length - 1]!,
    scope.organizationId,
    scope.tenantId,
  ]
  let sql = `
    select bucket.day as day, count(distinct l.id)::int as count
    from (
      select generate_series(?::timestamptz, ?::timestamptz, interval '24 hours') as day
    ) bucket
    join wms_inventory_lots l
      on l.organization_id = ?
     and l.tenant_id = ?
     and l.deleted_at is null
     and l.status = 'available'
     and l.expires_at is not null
     and l.expires_at < bucket.day
     join wms_inventory_balances b
       on b.lot_id = l.id
      and b.organization_id = l.organization_id
      and b.tenant_id = l.tenant_id
      and b.deleted_at is null
      and (
        coalesce(b.quantity_on_hand, 0)
        - coalesce(b.quantity_reserved, 0)
        - coalesce(b.quantity_allocated, 0)
      ) > 0
  `
  if (scope.warehouseId) {
    sql += ' and b.warehouse_id = ?'
    params.push(scope.warehouseId)
  }
  sql += ' group by bucket.day order by bucket.day'
  return em.getConnection().execute<DailyCountRow[]>(sql, params)
}

async function loadAgingReservationsDailyCounts(
  em: EntityManager,
  scope: OperationalDashboardScope,
  dayBuckets: Date[],
): Promise<DailyCountRow[]> {
  if (dayBuckets.length === 0) return []
  const params: unknown[] = [
    dayBuckets[0]!,
    dayBuckets[dayBuckets.length - 1]!,
    scope.organizationId,
    scope.tenantId,
    String(AGING_RESERVATION_DAYS),
  ]
  let sql = `
    select bucket.day as day, count(r.id)::int as count
    from (
      select generate_series(?::timestamptz, ?::timestamptz, interval '24 hours') as day
    ) bucket
    join wms_inventory_reservations r
      on r.organization_id = ?
     and r.tenant_id = ?
     and r.deleted_at is null
     and r.status = 'active'
     and r.created_at <= bucket.day - (?::int * interval '24 hours')
  `
  sql = appendWarehouseFilter(sql, params, scope.warehouseId)
  sql += ' group by bucket.day order by bucket.day'
  return em.getConnection().execute<DailyCountRow[]>(sql, params)
}

export async function loadOperationalDashboard(
  em: EntityManager,
  scope: OperationalDashboardScope,
): Promise<OperationalDashboardPayload> {
  const now = new Date()
  const todayStart = startOfUtcDay(now)
  const tomorrowStart = addUtcDays(todayStart, 1)
  const yesterdayStart = addUtcDays(todayStart, -1)
  const agingCutoff = addUtcDays(todayStart, -AGING_RESERVATION_DAYS)
  const expiringCutoff = addUtcDays(todayStart, EXPIRING_SOON_DAYS)
  const trendStart = addUtcDays(todayStart, -(TREND_DAYS - 1))
  const dayBuckets = buildDailyBuckets(TREND_DAYS, now)
  const decryptionScope = resolveDecryptionScope(scope)

  const baseScope = {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null as Date | null,
  }

  if (scope.warehouseId) {
    const warehouse = await findOneWithDecryption(
      em,
      Warehouse,
      { id: scope.warehouseId, ...baseScope },
      undefined,
      decryptionScope,
    )
    if (!warehouse) {
      throw new OperationalDashboardWarehouseNotFoundError(scope.warehouseId)
    }
  }

  const warehouseFilter = scope.warehouseId ? { warehouse: scope.warehouseId } : {}

  const [profiles, balances, reservations, activityMovements] = await Promise.all([
    findWithDecryption(em, ProductInventoryProfile, baseScope, undefined, decryptionScope),
    findWithDecryption(
      em,
      InventoryBalance,
      { ...baseScope, ...warehouseFilter },
      { populate: ['warehouse', 'location', 'lot'] },
      decryptionScope,
    ),
    findWithDecryption(
      em,
      InventoryReservation,
      {
        ...baseScope,
        ...warehouseFilter,
        status: 'active',
        createdAt: { $lte: agingCutoff },
      },
      undefined,
      decryptionScope,
    ),
    findWithDecryption(
      em,
      InventoryMovement,
      { ...baseScope, ...warehouseFilter },
      {
        populate: ['warehouse', 'locationFrom', 'locationTo'],
        orderBy: { performedAt: 'DESC' },
        limit: ACTIVITY_LIMIT,
      },
      decryptionScope,
    ),
<<<<<<< HEAD
  ])

  const variantIdsByProduct = await loadVariantIdsForProductLevelProfiles(em, scope, profiles)
  const { lowStockCount, reorderCriticalCount } = computeLowStockCounts(
    profiles,
    balances,
    scope.warehouseId,
    variantIdsByProduct,
  )

  const agingReservationsCount = reservations.length

  const [
    todaysMoveCount,
    yesterdaysMoveCount,
    pastDueCount,
    expiringSoonCount,
    lowStockSparklineRows,
    reorderCriticalSparklineRows,
    expiringSoonSparklineRows,
    pastDueSparklineRows,
    agingReservationsSparklineRows,
    todaysMovesSparklineRows,
    monthlyTrends,
  ] = await Promise.all([
=======
    loadLowStockCounts(em, scope, now),
    loadAgingReservationsCount(em, scope, agingCutoff),
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
    countMovementsBetween(em, scope, todayStart, tomorrowStart),
    countMovementsBetween(em, scope, yesterdayStart, todayStart),
    loadPastDueLotCount(em, scope, todayStart),
    loadExpiringSoonLotCount(em, scope, todayStart, expiringCutoff),
    loadMovementDailyCounts(em, scope, trendStart, { types: ['adjust'], quantitySign: 'negative' }),
    loadMovementDailyCounts(em, scope, trendStart, { types: ['adjust'], quantitySign: 'negative' }),
    loadExpiringSoonDailyCounts(em, scope, dayBuckets),
    loadPastDueDailyCounts(em, scope, dayBuckets),
    loadAgingReservationsDailyCounts(em, scope, dayBuckets),
    loadMovementDailyCounts(em, scope, trendStart),
    loadMonthlyMovementTrends(
      em,
      scope,
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHLY_TREND_MONTHS - 1), 1)),
      now,
    ),
  ])

  const expiringSoonLots = deriveExpiryCardLots(
    balances,
    'expiringSoon',
    todayStart,
    expiringCutoff,
    scope,
  )
  const pastDueLots = deriveExpiryCardLots(balances, 'pastDue', todayStart, expiringCutoff, scope)

  const kpis: OperationalDashboardKpi[] = [
    {
      id: 'lowStock',
      count: lowStockCount,
      deltaSinceYesterday: null,
      sparkline: mapDailyCountsToSparkline(dayBuckets, lowStockSparklineRows),
    },
    {
      id: 'reorderCritical',
      count: reorderCriticalCount,
      deltaSinceYesterday: null,
      sparkline: mapDailyCountsToSparkline(dayBuckets, reorderCriticalSparklineRows),
    },
    {
      id: 'expiringSoon',
      count: expiringSoonCount,
      deltaSinceYesterday: null,
      sparkline: mapDailyCountsToSparkline(dayBuckets, expiringSoonSparklineRows),
    },
    {
      id: 'pastDue',
      count: pastDueCount,
      deltaSinceYesterday: null,
      sparkline: mapDailyCountsToSparkline(dayBuckets, pastDueSparklineRows),
    },
    {
      id: 'agingReservations',
      count: agingReservationsCount,
      deltaSinceYesterday: null,
      sparkline: mapDailyCountsToSparkline(dayBuckets, agingReservationsSparklineRows),
    },
    {
      id: 'todaysMoves',
      count: todaysMoveCount,
      deltaSinceYesterday: todaysMoveCount - yesterdaysMoveCount,
      sparkline: mapDailyCountsToSparkline(dayBuckets, todaysMovesSparklineRows),
    },
  ]

  const variantIds = Array.from(new Set(activityMovements.map((movement) => movement.catalogVariantId)))
  const variantSkus = await loadVariantSkus(em, scope, variantIds)

  const asnIdsNeedingLookup = Array.from(
    new Set(
      activityMovements
        .map((movement) => {
          if (extractActivityAsnReferenceNumber(movement.metadata)) return null
          return extractActivityAsnId(movement.metadata)
        })
        .filter((id): id is string => Boolean(id)),
    ),
  )
  const asnReferenceNumbers = await loadAsnReferenceNumbers(em, scope, asnIdsNeedingLookup)

  const recentActivity: OperationalDashboardActivityRow[] = activityMovements.map((movement) => {
    const warehouseLabel = resolveWarehouseLabel(movement.warehouse, movement.warehouse.id)
    const source = extractActivityMovementSource(movement.metadata)
    const metadataAsnReference = extractActivityAsnReferenceNumber(movement.metadata)
    const asnId = extractActivityAsnId(movement.metadata)
    const referenceLabel =
      metadataAsnReference ?? (asnId ? asnReferenceNumbers.get(asnId) ?? null : null)
    const reasonCode =
      movement.reasonCode?.trim() || (source === 'asn_receive' ? 'asn_receive' : null)
    return {
      id: movement.id,
      movementType: movement.type,
      quantity: toOperationalDashboardNumber(movement.quantity),
      variantSku: variantSkus.get(movement.catalogVariantId) ?? null,
      variantId: movement.catalogVariantId,
      referenceType: movement.referenceType ?? null,
      referenceId: movement.referenceId ?? null,
      referenceLabel,
      reason: movement.reason ?? null,
      reasonCode,
      source,
      locationLabel: resolveLocationLabel(
        warehouseLabel,
        movement.locationFrom?.code,
        movement.locationTo?.code,
      ),
      performedAt: movement.performedAt.toISOString(),
    }
  })

  const expiryLots = buildExpiryLotRows(
    expiringSoonLots,
    pastDueLots,
    balances,
    scope.warehouseId,
  )

  return {
    lastUpdatedAt: now.toISOString(),
    warehouseId: scope.warehouseId ?? null,
    kpis,
    expiryLots,
    monthlyTrends,
    recentActivity,
  }
}
