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
  buildWmsDatasetPlan,
  buildZoneRows,
} from '../generator'
import { WMS_PERF_PROFILE_DEFS } from '../profile'
import { MOVEMENT_TYPE_BY_CODE } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const OWNERS = [
  '33333333-3333-4333-8333-333333333331',
  '33333333-3333-4333-8333-333333333332',
]
const ANCHOR = new Date('2026-12-23T00:00:00Z')
const PROFILE = WMS_PERF_PROFILE_DEFS['perf-v1']

describe('wms perfSeed generator', () => {
  it('produces exact XS frozen perf-v1 counts and is 100% deterministic', () => {
    const first = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 1,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })
    const second = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 1,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })

    expect(first.counts).toEqual({
      wms_warehouses: 2,
      wms_warehouse_zones: 6,
      wms_warehouse_locations: 80,
      wms_product_inventory_profiles: 150,
      wms_inventory_lots: 300,
      wms_asns: 50,
      wms_receiving_lines: 200,
      wms_putaway_tasks: 150,
      wms_inventory_movements: 2_400,
      wms_inventory_balances: 600,
      wms_inventory_reservations: 300,
      wms_sales_order_warehouse_assignments: 200,
    })

    expect(buildWarehouseRows(first)).toEqual(buildWarehouseRows(second))
    expect(buildLocationRows(first)).toEqual(buildLocationRows(second))
    expect(buildBalanceRows(first, 0, 20)).toEqual(buildBalanceRows(second, 0, 20))
    expect(buildMovementRows(first, 0, 20)).toEqual(buildMovementRows(second, 0, 20))
    expect(buildReservationRows(first, 0, 20)).toEqual(buildReservationRows(second, 0, 20))
  })

  it('omits generated quantity_available column from balance rows and guarantees zero movement/reservation drift', () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 1,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })

    const balanceRows = buildBalanceRows(plan)
    expect(balanceRows.length).toBe(plan.buckets.length)
    for (const row of balanceRows) {
      expect(row).not.toHaveProperty('quantity_available')
      const available =
        Number(row.quantity_on_hand) - Number(row.quantity_reserved) - Number(row.quantity_allocated)
      expect(available).toBeGreaterThanOrEqual(0)
    }

    // Recompute exact on_hand from every emitted movement row
    const movementRows = buildMovementRows(plan)
    const onHandByBucket = new Map<string, number>()
    for (const m of movementRows) {
      expect(m.reference_type).toBeTruthy()
      expect(m.reference_id).toBeTruthy()
      expect((m.received_at as Date).getTime()).toBeLessThanOrEqual((m.performed_at as Date).getTime())
      if (m.type === 'adjust') {
        expect((m.received_at as Date).getTime()).toBe((m.performed_at as Date).getTime())
      }
      const qty = Number(m.quantity)
      if (m.location_to_id) {
        const key = `${m.warehouse_id}::${m.location_to_id}::${m.catalog_variant_id}::${m.lot_id ?? ''}::${m.serial_number ?? ''}`
        onHandByBucket.set(key, (onHandByBucket.get(key) ?? 0) + qty)
      }
      if (m.location_from_id) {
        const key = `${m.warehouse_id}::${m.location_from_id}::${m.catalog_variant_id}::${m.lot_id ?? ''}::${m.serial_number ?? ''}`
        onHandByBucket.set(key, (onHandByBucket.get(key) ?? 0) - qty)
      }
    }

    // Recompute reserved & allocated from every active reservation row
    const reservationRows = buildReservationRows(plan)
    const reservedByBucket = new Map<string, number>()
    const allocatedByBucket = new Map<string, number>()
    for (const r of reservationRows) {
      if (r.status !== 'active') continue
      const meta = JSON.parse(String(r.metadata)) as {
        allocationState: 'reserved' | 'allocated'
        allocatedBuckets: Array<{
          locationId: string
          lotId: string | null
          serialNumber: string | null
          quantity: number
        }>
      }
      expect(meta.allocatedBuckets.length).toBeGreaterThan(0)
      for (const b of meta.allocatedBuckets) {
        const key = `${r.warehouse_id}::${b.locationId}::${r.catalog_variant_id}::${b.lotId ?? ''}::${b.serialNumber ?? ''}`
        if (meta.allocationState === 'allocated') {
          allocatedByBucket.set(key, (allocatedByBucket.get(key) ?? 0) + b.quantity)
        } else {
          reservedByBucket.set(key, (reservedByBucket.get(key) ?? 0) + b.quantity)
        }
      }
    }

    // Bidirectional parity: every balance matches expected AND no orphan non-zero movement/reservation bucket exists
    const balanceKeys = new Set<string>()
    for (const b of balanceRows) {
      const key = `${b.warehouse_id}::${b.location_id}::${b.catalog_variant_id}::${b.lot_id ?? ''}::${b.serial_number ?? ''}`
      balanceKeys.add(key)
      expect(Number(b.quantity_on_hand)).toBeCloseTo(onHandByBucket.get(key) ?? 0, 4)
      expect(Number(b.quantity_reserved)).toBeCloseTo(reservedByBucket.get(key) ?? 0, 4)
      expect(Number(b.quantity_allocated)).toBeCloseTo(allocatedByBucket.get(key) ?? 0, 4)
    }

    for (const [key, qty] of onHandByBucket.entries()) {
      if (Math.abs(qty) > 0.0001) {
        expect(balanceKeys.has(key)).toBe(true)
      }
    }
    for (const [key, qty] of reservedByBucket.entries()) {
      if (qty > 0.0001) expect(balanceKeys.has(key)).toBe(true)
    }
    for (const [key, qty] of allocatedByBucket.entries()) {
      if (qty > 0.0001) expect(balanceKeys.has(key)).toBe(true)
    }
  })

  it('satisfies all 13 partial unique indexes, domain distributions, and skew tolerances', () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'S',
      seed: 42,
      anchor: ANCHOR,
      scale: 1,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })

    // 1. Primary warehouse + inactive warehouse on S
    const whRows = buildWarehouseRows(plan)
    expect(whRows.filter((w) => w.is_primary === true)).toHaveLength(1)
    expect(whRows.filter((w) => w.is_active === false)).toHaveLength(1)
    expect(new Set(whRows.map((w) => w.code)).size).toBe(whRows.length)

    // 2. Zones unique per warehouse
    const zoneRows = buildZoneRows(plan)
    expect(new Set(zoneRows.map((z) => `${z.warehouse_id}:${z.code}`)).size).toBe(zoneRows.length)

    // 3. Locations unique per warehouse & parent inserted before child (acyclic)
    const locRows = buildLocationRows(plan)
    expect(new Set(locRows.map((l) => `${l.warehouse_id}:${l.code}`)).size).toBe(locRows.length)
    const seenLocIds = new Set<string>()
    for (const l of locRows) {
      if (l.parent_id) expect(seenLocIds.has(String(l.parent_id))).toBe(true)
      seenLocIds.add(String(l.id))
    }

    // 4. Profiles unique product-level & variant-level + tracking invariants
    const profileRows = buildProfileRows(plan)
    const productProfKeys = new Set<string>()
    const variantProfKeys = new Set<string>()
    for (const p of profileRows) {
      if (p.track_expiration) {
        expect(p.default_strategy).toBe('fefo')
        expect(p.track_lot).toBe(true)
      }
      if (p.catalog_variant_id === null) {
        productProfKeys.add(String(p.catalog_product_id))
      } else {
        variantProfKeys.add(String(p.catalog_variant_id))
      }
    }
    expect(productProfKeys.size).toBe(profileRows.filter((p) => p.catalog_variant_id === null).length)
    expect(variantProfKeys.size).toBe(profileRows.filter((p) => p.catalog_variant_id !== null).length)

    // 5. Lots unique + date ordering + status mix
    const lotRows = buildLotRows(plan)
    expect(new Set(lotRows.map((l) => `${l.catalog_variant_id}:${l.lot_number}`)).size).toBe(lotRows.length)
    let available = 0
    let expired = 0
    let hold = 0
    let quarantine = 0
    for (const l of lotRows) {
      if (l.status === 'available') available += 1
      else if (l.status === 'expired') expired += 1
      else if (l.status === 'hold') hold += 1
      else if (l.status === 'quarantine') quarantine += 1
      if (l.manufactured_at && l.best_before_at) {
        expect((l.manufactured_at as Date).getTime()).toBeLessThanOrEqual((l.best_before_at as Date).getTime())
      }
      if (l.best_before_at && l.expires_at) {
        expect((l.best_before_at as Date).getTime()).toBeLessThanOrEqual((l.expires_at as Date).getTime())
      }
    }
    expect(available / lotRows.length).toBeCloseTo(0.74, 1)
    expect(expired / lotRows.length).toBeCloseTo(0.10, 1)
    expect(hold / lotRows.length).toBeCloseTo(0.10, 1)
    expect(quarantine / lotRows.length).toBeCloseTo(0.06, 1)

    // 6. ASNs source_key unique + receiving lines QC-fail emits 0 movements/putaway
    const asnRows = buildAsnRows(plan)
    const sourceKeys = asnRows.map((a) => a.source_key).filter((k): k is string => k !== null)
    expect(new Set(sourceKeys).size).toBe(sourceKeys.length)

    const receivingRows = buildReceivingLineRows(plan)
    const failedLineIds = new Set(
      receivingRows.filter((l) => l.qc_status === 'failed').map((l) => String(l.id)),
    )
    expect(failedLineIds.size).toBeGreaterThan(0)
    const putawayRows = buildPutawayTaskRows(plan)
    const nonCancelledPutawayKeys = putawayRows
      .filter((t) => t.status !== 'cancelled')
      .map((t) => t.putaway_key)
    expect(new Set(nonCancelledPutawayKeys).size).toBe(nonCancelledPutawayKeys.length)
    for (const t of putawayRows) {
      if (t.status === 'cancelled') expect(t.putaway_key).toBeNull()
      const meta = JSON.parse(String(t.metadata)) as { receivingLineId: string }
      expect(failedLineIds.has(meta.receivingLineId)).toBe(false)
    }

    // 7. Movements type distribution within ±2pp
    const typeCounts = new Map<string, number>()
    for (let i = 0; i < plan.movements.length; i += 1) {
      const t = MOVEMENT_TYPE_BY_CODE[plan.movements.typeCode[i]]
      typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1)
    }
    const totalMov = plan.movements.length
    expect((typeCounts.get('receipt') ?? 0) / totalMov).toBeGreaterThanOrEqual(0.30)
    expect((typeCounts.get('receipt') ?? 0) / totalMov).toBeLessThanOrEqual(0.34)
    expect((typeCounts.get('putaway') ?? 0) / totalMov).toBeGreaterThanOrEqual(0.16)
    expect((typeCounts.get('putaway') ?? 0) / totalMov).toBeLessThanOrEqual(0.20)
    const pps =
      ((typeCounts.get('pick') ?? 0) + (typeCounts.get('pack') ?? 0) + (typeCounts.get('ship') ?? 0)) / totalMov
    expect(pps).toBeGreaterThanOrEqual(0.26)
    expect(pps).toBeLessThanOrEqual(0.30)

    // 8. Balance serial uniqueness & hot warehouse skew (60% ± 5pp) & hot SKU skew (>= 45%)
    const balRows = buildBalanceRows(plan)
    const serialKeys = balRows
      .filter((b) => b.serial_number !== null)
      .map((b) => `${b.warehouse_id}:${b.location_id}:${b.catalog_variant_id}:${b.serial_number}`)
    expect(new Set(serialKeys).size).toBe(serialKeys.length)

    const hotWhIds = new Set(plan.hotWarehouseIndices.map((idx) => plan.warehouses[idx].id))
    const hotWhBalances = balRows.filter((b) => hotWhIds.has(String(b.warehouse_id))).length
    expect(hotWhBalances / balRows.length).toBeGreaterThanOrEqual(0.55)
    expect(hotWhBalances / balRows.length).toBeLessThanOrEqual(0.65)

    const hotVarIds = new Set(plan.variants.filter((v) => v.isHot).map((v) => v.variantId))
    const hotSkuBalances = balRows.filter((b) => hotVarIds.has(String(b.catalog_variant_id))).length
    expect(hotSkuBalances / balRows.length).toBeGreaterThanOrEqual(0.45)

    // 8b. Low-stock KPI ratios evaluated over active (variant, warehouse) pairs on reservable locations
    // matching loadOperationalDashboard.ts (12% ± 3pp below reorder_point, 5% ± 2pp below safety_stock)
    const reservableLocIds = new Set(plan.locations.filter((l) => l.isReservable).map((l) => l.id))
    const availableByVarWh = new Map<string, number>()
    for (const b of balRows) {
      if (!reservableLocIds.has(String(b.location_id))) continue
      const key = `${b.catalog_variant_id}::${b.warehouse_id}`
      const avail = Number(b.quantity_on_hand) - Number(b.quantity_reserved) - Number(b.quantity_allocated)
      availableByVarWh.set(key, (availableByVarWh.get(key) ?? 0) + avail)
    }
    const profileByVariantId = new Map<string, { reorder: number; safety: number }>()
    for (const p of profileRows) {
      if (p.catalog_variant_id) {
        profileByVariantId.set(String(p.catalog_variant_id), {
          reorder: Number(p.reorder_point),
          safety: Number(p.safety_stock),
        })
      }
    }
    let lowStockPairs = 0
    let criticalPairs = 0
    for (const [key, avail] of availableByVarWh.entries()) {
      const [varId] = key.split('::')
      const prof = profileByVariantId.get(varId)
      if (!prof || (prof.reorder <= 0 && prof.safety <= 0)) continue
      if (avail <= prof.reorder) lowStockPairs += 1
      if (prof.safety > 0 && avail <= prof.safety) criticalPairs += 1
    }
    const totalPairs = availableByVarWh.size
    expect(lowStockPairs / totalPairs).toBeGreaterThanOrEqual(0.09)
    expect(lowStockPairs / totalPairs).toBeLessThanOrEqual(0.15)
    expect(criticalPairs / totalPairs).toBeGreaterThanOrEqual(0.03)
    expect(criticalPairs / totalPairs).toBeLessThanOrEqual(0.07)

    // 9. Reservations idempotency_key unique + sales order assignment alignment
    const assignRows = buildAssignmentRows(plan)
    const whByOrder = new Map<string, string>()
    for (const a of assignRows) {
      whByOrder.set(String(a.sales_order_id), String(a.warehouse_id))
    }
    expect(whByOrder.size).toBe(assignRows.length)

    const resRows = buildReservationRows(plan)
    const activeResKeys = resRows.filter((r) => r.status === 'active').map((r) => r.idempotency_key)
    expect(new Set(activeResKeys).size).toBe(activeResKeys.length)
    for (const r of resRows) {
      if (r.source_type === 'order') {
        expect(whByOrder.get(String(r.source_id))).toBe(String(r.warehouse_id))
      }
      if (r.status === 'active' && r.lot_id) {
        const lot = plan.lots.find((l) => l.id === r.lot_id)
        expect(lot?.status).toBe('available')
        if (lot?.expiresAt) {
          expect(lot.expiresAt.getTime()).toBeGreaterThan(ANCHOR.getTime())
        }
      }
    }
  })

  it('respects small --scale structural minimums and primary warehouse suppression', () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
      hasExistingPrimaryWarehouse: true,
    })

    expect(plan.warehouses.length).toBeGreaterThanOrEqual(1)
    expect(plan.warehouses.every((w) => !w.isPrimary)).toBe(true)
    expect(plan.zones.length).toBeGreaterThanOrEqual(2)
    expect(plan.warehouses[0].dockLocationIndices.length).toBeGreaterThanOrEqual(1)
    expect(plan.warehouses[0].stagingLocationIndices.length).toBeGreaterThanOrEqual(1)
    expect(plan.warehouses[0].storageLocationIndices.length).toBeGreaterThanOrEqual(4)
    expect(plan.asns.length).toBe(4)
    expect(plan.asns.some((a) => a.status === 'received' || a.status === 'closed')).toBe(true)
    expect(plan.targets.putawayTasks).toBe(8)
    expect(plan.putawayTasks.length).toBe(8)
    expect(plan.counts.wms_putaway_tasks).toBe(8)
    expect(plan.counts.wms_inventory_lots).toBe(30)
    expect(new Set(plan.variants.map((v) => v.trackingMode))).toEqual(
      new Set(['standard', 'lot_expiry', 'lot_only', 'serial']),
    )
    expect(new Set(plan.putawayTasks.map((t) => t.status)).size).toBeGreaterThan(1)
  })

  it('caps unique tables cleanly in linked mode when upstream pools are smaller than tier targets', () => {
    const linkedVariants = [
      { productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', variantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', sku: 'SKU-LINK-1' },
      { productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', variantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', sku: 'SKU-LINK-2' },
      { productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', variantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3', sku: 'SKU-LINK-3' },
    ]
    const linkedOrders = [
      { orderId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', status: 'confirmed' },
      { orderId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2', status: 'fulfilled' },
    ]
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 1,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'linked',
      linkedPools: {
        variants: linkedVariants,
        orders: linkedOrders,
        vendors: [],
        pools: [],
        catalogInputs: { catalog: false, sales: false, customers: false },
      },
    })

    expect(plan.profiles.filter((p) => p.catalogVariantId === null).length).toBeLessThanOrEqual(2)
    expect(plan.assignments.length).toBe(2)
    expect(plan.asns.every((a) => a.vendorId === null)).toBe(true)
    const allowedVariants = new Set(linkedVariants.map((v) => v.variantId))
    expect(plan.buckets.every((b) => allowedVariants.has(plan.variants[b.variantIndex].variantId))).toBe(true)
  })

  it('preserves healthy stock, movements, and active reservations with a single-variant linked pool', () => {
    const singleVariant = [
      { productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', variantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', sku: 'SKU-SOLO' },
    ]
    const singleOrder = [
      { orderId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', status: 'confirmed' },
    ]
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'linked',
      linkedPools: {
        variants: singleVariant,
        orders: singleOrder,
        vendors: [],
        pools: [],
        catalogInputs: { catalog: false, sales: false, customers: false },
      },
    })

    expect(plan.variants[0].lowStockTier).toBe('none')
    expect(plan.movements.length).toBeGreaterThanOrEqual(plan.targets.movements)
    expect(plan.reservations.some((r) => r.status === 'active')).toBe(true)
  })

  it('does not let a high-variant first product starve subsequent products in linked mode', () => {
    const linkedVariants = [
      // Product 0 has 30 variants
      ...Array.from({ length: 30 }, (_, i) => ({
        productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0000',
        variantId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb${String(i).padStart(4, '0')}`,
        sku: `P0-V${i}`,
      })),
      // Products 1..15 each have 1 variant (spanning tracking modes including lot_expiry & serial)
      ...Array.from({ length: 15 }, (_, i) => ({
        productId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa${String(i + 1).padStart(4, '0')}`,
        variantId: `bbbbbbbb-bbbb-4bbb-8bbb-cccccccc${String(i + 1).padStart(4, '0')}`,
        sku: `P${i + 1}-V1`,
      })),
    ]
    const linkedOrders = [{ orderId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', status: 'confirmed' }]
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05, // targets.products = 10 -> maxTotalVariants = 20
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'linked',
      linkedPools: {
        variants: linkedVariants,
        orders: linkedOrders,
        vendors: [],
        pools: [],
        catalogInputs: { catalog: false, sales: false, customers: false },
      },
    })

    const distinctProducts = new Set(plan.variants.map((v) => v.productId))
    expect(distinctProducts.size).toBe(10)
    expect(plan.profiles.filter((p) => p.catalogVariantId === null).length).toBe(10)
  })

  it('sizes location capacityUnits and capacityWeight with >= 2x headroom above seeded stock and pending putaway', () => {
    const cases: Array<{ tier: 'XS' | 'S' | 'M'; scale: number }> = [
      { tier: 'XS', scale: 0.05 },
      { tier: 'XS', scale: 1 },
      { tier: 'S', scale: 1 },
      { tier: 'M', scale: 1 },
    ]

    const expectedWeightRatio: Record<string, number> = {
      dock: 5,
      staging: 5,
      rack: 2.5,
      bin: 2,
      slot: 2,
    }

    for (const { tier, scale } of cases) {
      const plan = buildWmsDatasetPlan({
        profile: PROFILE,
        tier,
        seed: 42,
        anchor: ANCHOR,
        scale,
        scope: SCOPE,
        owners: OWNERS,
        referenceMode: 'standalone',
      })

      const onHandByLocation = new Float64Array(plan.locations.length)
      for (const bucket of plan.buckets) {
        if (bucket.onHand > 0) onHandByLocation[bucket.locationIndex] += bucket.onHand
      }

      const pendingIncomingByLocation = new Float64Array(plan.locations.length)
      let maxUnassignedPutawayQty = 0
      for (const task of plan.putawayTasks) {
        if (task.status !== 'open' && task.status !== 'in_progress') continue
        if (task.targetLocationIndex !== null) {
          pendingIncomingByLocation[task.targetLocationIndex] += task.quantity
        } else if (task.quantity > maxUnassignedPutawayQty) {
          maxUnassignedPutawayQty = task.quantity
        }
      }

      for (const loc of plan.locations) {
        if (loc.type === 'zone' || loc.type === 'aisle') {
          expect(loc.capacityUnits).toBeNull()
          expect(loc.capacityWeight).toBeNull()
          continue
        }

        const capUnits = Number(loc.capacityUnits)
        const capWeight = Number(loc.capacityWeight)
        expect(Number.isFinite(capUnits)).toBe(true)
        expect(Number.isFinite(capWeight)).toBe(true)

        const extraUnassigned = loc.type === 'bin' || loc.type === 'slot' ? maxUnassignedPutawayQty : 0
        const requiredLoad = onHandByLocation[loc.index] + pendingIncomingByLocation[loc.index] + extraUnassigned
        expect(capUnits).toBeGreaterThanOrEqual(requiredLoad * 2)
        expect(capWeight).toBeCloseTo(capUnits * expectedWeightRatio[loc.type], 4)

        if (loc.type === 'rack') {
          expect(loc.constraints?.maxLoadKg).toBe(capWeight)
        }
      }

      // Serialized location rows reflect the dynamically sized capacities
      const locRows = buildLocationRows(plan)
      expect(locRows[0].capacity_units).toBe(plan.locations[0].capacityUnits)
      expect(locRows[0].capacity_weight).toBe(plan.locations[0].capacityWeight)
    }
  })
})
