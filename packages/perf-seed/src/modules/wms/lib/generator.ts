import {
  createRng,
  createSeedNamespace,
  seedRecordId,
  zipfWeights,
  type Rng,
} from '@open-mercato/shared/lib/perfSeed'
import type {
  AsnStatus,
  InventoryLotStatus,
  InventoryReservationSourceType,
  InventoryReservationStatus,
  InventoryStrategy,
  PutawayTaskStatus,
  WarehouseLocationType,
} from '@open-mercato/core/modules/wms/data/entities'
import { startOfUtcDay } from '@open-mercato/core/modules/wms/lib/expiry'
import {
  QC_REJECTION_REASONS,
  resolveWmsTargets,
  WAREHOUSE_CITIES,
  WAREHOUSE_REGION_LABELS,
  WMS_UOM_CODES,
  ZONE_TEMPLATES,
  type ResolvedWmsTargets,
  type WmsPerfProfile,
} from './profile'
import {
  MOVEMENT_REF_KIND,
  MOVEMENT_REF_TYPE_BY_CODE,
  MOVEMENT_TYPE_BY_CODE,
  type CompactMovementStore,
  type LinkedOrderRef,
  type LinkedVariantRef,
  type LotExpiryCategory,
  type LowStockTier,
  type MovementRefTypeCode,
  type MovementTypeCode,
  type PerfTier,
  type PlannedAsn,
  type PlannedBalanceBucket,
  type PlannedLocation,
  type PlannedLot,
  type PlannedProfile,
  type PlannedPutawayTask,
  type PlannedReceivingLine,
  type PlannedReservation,
  type PlannedSalesOrderAssignment,
  type PlannedVariant,
  type PlannedWarehouse,
  type PlannedZone,
  type SeedScope,
  type SqlRow,
  type TrackingMode,
  type WmsLinkedPools,
  type WmsManifestCounts,
  type WmsReferenceMode,
} from './types'

const DAY_SEC = 86_400
const DAY_MS = DAY_SEC * 1_000
const AGING_RESERVATION_DAYS = 7

const UOM_WEIGHTS = [60, 8, 5, 5, 4, 4, 9, 5] as const // matches WMS_UOM_CODES order (pc heavy)

export type WmsGeneratorInput = {
  profile: WmsPerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  scale: number
  scope: SeedScope
  owners: readonly string[]
  referenceMode: WmsReferenceMode
  linkedPools?: WmsLinkedPools | null
  hasExistingPrimaryWarehouse?: boolean
}

export type WmsDatasetPlan = {
  namespace: string
  profile: WmsPerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  anchorStartSec: number
  scale: number
  scope: SeedScope
  owners: readonly string[]
  referenceMode: WmsReferenceMode
  hasExistingPrimaryWarehouse: boolean
  targets: ResolvedWmsTargets
  warehouses: PlannedWarehouse[]
  activeWarehouseIndices: number[]
  hotWarehouseIndices: number[]
  zones: PlannedZone[]
  locations: PlannedLocation[]
  variants: PlannedVariant[]
  profiles: PlannedProfile[]
  lots: PlannedLot[]
  asns: PlannedAsn[]
  receivingLines: PlannedReceivingLine[]
  putawayTasks: PlannedPutawayTask[]
  buckets: PlannedBalanceBucket[]
  movements: CompactMovementStore
  reservations: PlannedReservation[]
  assignments: PlannedSalesOrderAssignment[]
  counts: WmsManifestCounts
}

export function wmsSeedNamespace(input: {
  profile: WmsPerfProfile
  seed: number
  scope: SeedScope
}): string {
  return createSeedNamespace({
    suite: 'wms',
    profile: input.profile.id,
    seed: input.seed,
    scope: input.scope,
  })
}

export function firstWarehouseId(input: {
  profile: WmsPerfProfile
  seed: number
  scope: SeedScope
}): string {
  return seedRecordId(wmsSeedNamespace(input), 'warehouse', 0)
}

export const FIRST_WAREHOUSE_CODE = 'WH-PERF-001'

function formatNumeric4(value: number): string {
  return value.toFixed(4)
}

const LOCATION_CAPACITY_DEFAULTS: Partial<
  Record<WarehouseLocationType, { minUnits: number; weightPerUnit: number }>
> = {
  dock: { minUnits: 5_000, weightPerUnit: 5 },
  staging: { minUnits: 4_000, weightPerUnit: 5 },
  rack: { minUnits: 2_000, weightPerUnit: 2.5 },
  bin: { minUnits: 500, weightPerUnit: 2 },
  slot: { minUnits: 250, weightPerUnit: 2 },
}

const LOCATION_CAPACITY_HEADROOM_MULTIPLIER = 2

function roundUpCapacity(value: number): number {
  if (value <= 0) return 0
  const step = value >= 10_000 ? 1_000 : value >= 1_000 ? 500 : 100
  return Math.ceil(value / step) * step
}

function sizeLocationCapacities(
  locations: PlannedLocation[],
  buckets: readonly PlannedBalanceBucket[],
  putawayTasks: readonly PlannedPutawayTask[],
): void {
  const loadByLocation = new Float64Array(locations.length)
  for (const bucket of buckets) {
    if (bucket.onHand > 0) {
      loadByLocation[bucket.locationIndex] += bucket.onHand
    }
  }

  let maxUnassignedPutawayQty = 0
  for (const task of putawayTasks) {
    if (task.status !== 'open' && task.status !== 'in_progress') continue
    if (task.targetLocationIndex !== null) {
      loadByLocation[task.targetLocationIndex] += task.quantity
    } else if (task.quantity > maxUnassignedPutawayQty) {
      maxUnassignedPutawayQty = task.quantity
    }
  }

  const maxLoadByType: Partial<Record<WarehouseLocationType, number>> = {}
  for (const loc of locations) {
    if (loc.capacityUnits === null) continue
    const load = loadByLocation[loc.index]
    const prev = maxLoadByType[loc.type] ?? 0
    if (load > prev) maxLoadByType[loc.type] = load
  }

  const computeUnits = (type: WarehouseLocationType, extraPeak = 0): number => {
    const cfg = LOCATION_CAPACITY_DEFAULTS[type]
    if (!cfg) return 0
    const peak = (maxLoadByType[type] ?? 0) + extraPeak
    return Math.max(cfg.minUnits, roundUpCapacity(peak * LOCATION_CAPACITY_HEADROOM_MULTIPLIER))
  }

  const dockUnits = computeUnits('dock')
  const stagingUnits = computeUnits('staging')
  const slotUnits = computeUnits('slot', maxUnassignedPutawayQty)
  const binUnits = Math.max(computeUnits('bin', maxUnassignedPutawayQty), slotUnits)
  const rackUnits = Math.max(
    computeUnits('rack'),
    roundUpCapacity(Math.max(binUnits, slotUnits) * 4),
  )

  const unitsByType: Partial<Record<WarehouseLocationType, number>> = {
    dock: dockUnits,
    staging: stagingUnits,
    rack: rackUnits,
    bin: binUnits,
    slot: slotUnits,
  }

  for (const loc of locations) {
    if (loc.capacityUnits === null) continue
    const cfg = LOCATION_CAPACITY_DEFAULTS[loc.type]
    const units = unitsByType[loc.type]
    if (!cfg || units === undefined) continue
    const weight = units * cfg.weightPerUnit
    loc.capacityUnits = formatNumeric4(units)
    loc.capacityWeight = formatNumeric4(weight)
    if (loc.type === 'rack' && loc.constraints) {
      loc.constraints = { ...loc.constraints, maxLoadKg: weight }
    }
  }
}

function createCompactMovementStore(initialCapacity: number): CompactMovementStore {
  const capacity = Math.max(64, initialCapacity)
  return {
    length: 0,
    capacity,
    typeCode: new Uint8Array(capacity),
    warehouseIndex: new Uint16Array(capacity),
    locationFromIndex: new Int32Array(capacity),
    locationToIndex: new Int32Array(capacity),
    variantIndex: new Int32Array(capacity),
    lotIndex: new Int32Array(capacity),
    bucketIndex: new Int32Array(capacity),
    quantity: new Int32Array(capacity),
    refTypeCode: new Uint8Array(capacity),
    refKind: new Uint8Array(capacity),
    refIndex: new Int32Array(capacity),
    performedOffsetSec: new Int32Array(capacity),
    receivedOffsetSec: new Int32Array(capacity),
    ownerIndex: new Uint16Array(capacity),
  }
}

function growMovementStore(store: CompactMovementStore): void {
  const nextCapacity = Math.max(store.capacity * 2, store.length + 1024)
  const growU8 = (src: Uint8Array) => {
    const dst = new Uint8Array(nextCapacity)
    dst.set(src)
    return dst
  }
  const growU16 = (src: Uint16Array) => {
    const dst = new Uint16Array(nextCapacity)
    dst.set(src)
    return dst
  }
  const growI32 = (src: Int32Array) => {
    const dst = new Int32Array(nextCapacity)
    dst.set(src)
    return dst
  }
  store.capacity = nextCapacity
  store.typeCode = growU8(store.typeCode)
  store.warehouseIndex = growU16(store.warehouseIndex)
  store.locationFromIndex = growI32(store.locationFromIndex)
  store.locationToIndex = growI32(store.locationToIndex)
  store.variantIndex = growI32(store.variantIndex)
  store.lotIndex = growI32(store.lotIndex)
  store.bucketIndex = growI32(store.bucketIndex)
  store.quantity = growI32(store.quantity)
  store.refTypeCode = growU8(store.refTypeCode)
  store.refKind = growU8(store.refKind)
  store.refIndex = growI32(store.refIndex)
  store.performedOffsetSec = growI32(store.performedOffsetSec)
  store.receivedOffsetSec = growI32(store.receivedOffsetSec)
  store.ownerIndex = growU16(store.ownerIndex)
}

function pushMovement(
  store: CompactMovementStore,
  entry: {
    typeCode: MovementTypeCode
    warehouseIndex: number
    locationFromIndex: number
    locationToIndex: number
    variantIndex: number
    lotIndex: number
    bucketIndex: number
    quantity: number
    refTypeCode: MovementRefTypeCode
    refKind: number
    refIndex: number
    performedOffsetSec: number
    receivedOffsetSec: number
    ownerIndex: number
  },
): number {
  if (store.length >= store.capacity) {
    growMovementStore(store)
  }
  const idx = store.length
  store.length += 1
  store.typeCode[idx] = entry.typeCode
  store.warehouseIndex[idx] = entry.warehouseIndex
  store.locationFromIndex[idx] = entry.locationFromIndex
  store.locationToIndex[idx] = entry.locationToIndex
  store.variantIndex[idx] = entry.variantIndex
  store.lotIndex[idx] = entry.lotIndex
  store.bucketIndex[idx] = entry.bucketIndex
  store.quantity[idx] = entry.quantity
  store.refTypeCode[idx] = entry.refTypeCode
  store.refKind[idx] = entry.refKind
  store.refIndex[idx] = entry.refIndex
  store.performedOffsetSec[idx] = entry.performedOffsetSec
  store.receivedOffsetSec[idx] = Math.min(entry.receivedOffsetSec, entry.performedOffsetSec)
  store.ownerIndex[idx] = entry.ownerIndex
  return idx
}

function pickActiveWarehouse(
  rng: Rng,
  activeIndices: readonly number[],
  hotIndices: readonly number[],
): number {
  if (activeIndices.length <= 1) return activeIndices[0] ?? 0
  if (hotIndices.length > 0 && hotIndices.length < activeIndices.length) {
    if (rng.chance(0.6)) {
      return hotIndices[rng.int(0, hotIndices.length - 1)]
    }
    const coldCount = activeIndices.length - hotIndices.length
    const coldOffset = rng.int(0, coldCount - 1)
    let seen = 0
    const hotSet = new Set(hotIndices)
    for (const whIdx of activeIndices) {
      if (hotSet.has(whIdx)) continue
      if (seen === coldOffset) return whIdx
      seen += 1
    }
  }
  return activeIndices[rng.int(0, activeIndices.length - 1)]
}

function buildTopology(
  namespace: string,
  targets: ResolvedWmsTargets,
  hasExistingPrimaryWarehouse: boolean,
): {
  warehouses: PlannedWarehouse[]
  activeWarehouseIndices: number[]
  hotWarehouseIndices: number[]
  zones: PlannedZone[]
  locations: PlannedLocation[]
} {
  const warehouses: PlannedWarehouse[] = []
  const zones: PlannedZone[] = []
  const locations: PlannedLocation[] = []

  const activeCount = Math.max(1, targets.warehouses - targets.inactiveWarehouses)
  const hotCount = Math.max(1, Math.min(activeCount, Math.round(targets.warehouses * 0.25)))

  for (let whIndex = 0; whIndex < targets.warehouses; whIndex += 1) {
    const citySpec = WAREHOUSE_CITIES[whIndex % WAREHOUSE_CITIES.length]
    const regionLabel = WAREHOUSE_REGION_LABELS[whIndex % WAREHOUSE_REGION_LABELS.length]
    const code = `WH-PERF-${String(whIndex + 1).padStart(3, '0')}`
    const isActive = whIndex < activeCount
    const isPrimary = whIndex === 0 && !hasExistingPrimaryWarehouse
    const isHot = whIndex < hotCount && isActive

    const wh: PlannedWarehouse = {
      index: whIndex,
      id: seedRecordId(namespace, 'warehouse', whIndex),
      code,
      name: `${citySpec.city} ${regionLabel} ${String(whIndex + 1).padStart(2, '0')}`,
      isPrimary,
      isActive,
      isHot,
      addressLine1: `${10 + whIndex * 7} ${citySpec.street}`,
      city: citySpec.city,
      postalCode: `${citySpec.postalPrefix}${String(100 + whIndex).slice(-3)}`,
      country: citySpec.country,
      timezone: citySpec.timezone,
      dockLocationIndices: [],
      stagingLocationIndices: [],
      storageLocationIndices: [],
      retStorageLocationIndices: [],
    }
    warehouses.push(wh)

    for (let z = 0; z < targets.zonesPerWarehouse; z += 1) {
      const tpl = ZONE_TEMPLATES[z % ZONE_TEMPLATES.length]
      zones.push({
        index: zones.length,
        id: seedRecordId(namespace, 'zone', whIndex, z),
        warehouseIndex: whIndex,
        code: tpl.code,
        name: `${tpl.name} (${code})`,
        priority: tpl.priority,
      })
    }

    // Locations per warehouse: dock + staging + acyclic tree (zone -> aisle -> rack -> bin/slot)
    for (let d = 0; d < targets.dockPerWarehouse; d += 1) {
      const locIdx = locations.length
      locations.push({
        index: locIdx,
        id: seedRecordId(namespace, 'location', whIndex, 'dock', d),
        warehouseIndex: whIndex,
        code: `DOCK-${String(d + 1).padStart(2, '0')}`,
        type: 'dock',
        parentIndex: null,
        isActive,
        isReservable: false,
        isRetZone: false,
        capacityUnits: '5000.0000',
        capacityWeight: '25000.0000',
        constraints: { dockDoor: d + 1, direction: d === 0 ? 'inbound' : 'outbound' },
      })
      wh.dockLocationIndices.push(locIdx)
    }

    for (let s = 0; s < targets.stagingPerWarehouse; s += 1) {
      const locIdx = locations.length
      locations.push({
        index: locIdx,
        id: seedRecordId(namespace, 'location', whIndex, 'staging', s),
        warehouseIndex: whIndex,
        code: `STG-${String(s + 1).padStart(2, '0')}`,
        type: 'staging',
        parentIndex: null,
        isActive,
        isReservable: false,
        isRetZone: false,
        capacityUnits: '4000.0000',
        capacityWeight: '20000.0000',
        constraints: { stagingLane: s + 1, maxDwellHours: 24 },
      })
      wh.stagingLocationIndices.push(locIdx)
    }

    const storageTotal = Math.max(7, targets.locationsPerWarehouse - targets.dockPerWarehouse - targets.stagingPerWarehouse)
    const zoneNodeCount = Math.min(
      targets.zonesPerWarehouse,
      Math.max(1, Math.floor(storageTotal / 10)),
    )
    const aisleNodeCount = Math.max(
      1,
      Math.min(zoneNodeCount * 2, Math.floor((storageTotal - zoneNodeCount) / 5)),
    )
    const rackNodeCount = Math.max(
      1,
      Math.min(aisleNodeCount * 2, Math.floor((storageTotal - zoneNodeCount - aisleNodeCount) / 3)),
    )
    const leafNodeCount = Math.max(4, storageTotal - zoneNodeCount - aisleNodeCount - rackNodeCount)

    const zoneNodeIndices: number[] = []
    const retZoneNodeIdx = targets.zonesPerWarehouse >= 6 ? zoneNodeCount - 1 : -1

    for (let zn = 0; zn < zoneNodeCount; zn += 1) {
      const tpl = ZONE_TEMPLATES[zn % ZONE_TEMPLATES.length]
      const locIdx = locations.length
      locations.push({
        index: locIdx,
        id: seedRecordId(namespace, 'location', whIndex, 'zone', zn),
        warehouseIndex: whIndex,
        code: `ZN-${tpl.code}-${String(zn + 1).padStart(2, '0')}`,
        type: 'zone',
        parentIndex: null,
        isActive,
        isReservable: true,
        isRetZone: zn === retZoneNodeIdx || tpl.code === 'RET',
        capacityUnits: null,
        capacityWeight: null,
        constraints: { zoneCode: tpl.code, temperatureControlled: tpl.code === 'COLD' },
      })
      zoneNodeIndices.push(locIdx)
    }

    const aisleNodeIndices: number[] = []
    for (let a = 0; a < aisleNodeCount; a += 1) {
      const parentZoneLocIdx = zoneNodeIndices[a % zoneNodeIndices.length]
      const parentLoc = locations[parentZoneLocIdx]
      const locIdx = locations.length
      locations.push({
        index: locIdx,
        id: seedRecordId(namespace, 'location', whIndex, 'aisle', a),
        warehouseIndex: whIndex,
        code: `A${String(a + 1).padStart(2, '0')}`,
        type: 'aisle',
        parentIndex: parentZoneLocIdx,
        isActive,
        isReservable: true,
        isRetZone: parentLoc.isRetZone,
        capacityUnits: null,
        capacityWeight: null,
        constraints: { aisleNumber: a + 1 },
      })
      aisleNodeIndices.push(locIdx)
    }

    const rackNodeIndices: number[] = []
    for (let r = 0; r < rackNodeCount; r += 1) {
      const parentAisleLocIdx = aisleNodeIndices[r % aisleNodeIndices.length]
      const parentLoc = locations[parentAisleLocIdx]
      const locIdx = locations.length
      locations.push({
        index: locIdx,
        id: seedRecordId(namespace, 'location', whIndex, 'rack', r),
        warehouseIndex: whIndex,
        code: `R${String(r + 1).padStart(3, '0')}`,
        type: 'rack',
        parentIndex: parentAisleLocIdx,
        isActive,
        isReservable: true,
        isRetZone: parentLoc.isRetZone,
        capacityUnits: '2000.0000',
        capacityWeight: '5000.0000',
        constraints: { levels: 4, maxLoadKg: 5000 },
      })
      rackNodeIndices.push(locIdx)
    }

    for (let b = 0; b < leafNodeCount; b += 1) {
      const parentRackLocIdx = rackNodeIndices[b % rackNodeIndices.length]
      const parentLoc = locations[parentRackLocIdx]
      const locType: WarehouseLocationType = b % 10 < 7 ? 'bin' : 'slot'
      const prefix = locType === 'bin' ? 'BIN' : 'SLT'
      const locIdx = locations.length
      locations.push({
        index: locIdx,
        id: seedRecordId(namespace, 'location', whIndex, 'leaf', b),
        warehouseIndex: whIndex,
        code: `${prefix}-${String(b + 1).padStart(4, '0')}`,
        type: locType,
        parentIndex: parentRackLocIdx,
        isActive,
        isReservable: true,
        isRetZone: parentLoc.isRetZone,
        capacityUnits: locType === 'bin' ? '500.0000' : '250.0000',
        capacityWeight: locType === 'bin' ? '1000.0000' : '500.0000',
        constraints: {
          pickPriority: b + 1,
          fastPick: b < Math.max(2, Math.floor(leafNodeCount * 0.2)),
          retZone: parentLoc.isRetZone,
        },
      })
      wh.storageLocationIndices.push(locIdx)
      if (parentLoc.isRetZone) {
        wh.retStorageLocationIndices.push(locIdx)
      }
    }
  }

  const activeWarehouseIndices = warehouses.filter((w) => w.isActive).map((w) => w.index)
  const hotWarehouseIndices = warehouses.filter((w) => w.isHot).map((w) => w.index)

  return { warehouses, activeWarehouseIndices, hotWarehouseIndices, zones, locations }
}

// Interleaved 20-slot cycle: 12 standard (6 fifo, 6 lifo = 60%), 4 lot_expiry (fefo = 20%),
// 2 lot_only (1 fifo, 1 lifo = 10%), 2 serial (fifo = 10%).
// Slot 0 stays standard so 1-product linked pools default to standard, while every 10-product
// small-scale slice (e.g. XS --scale 0.05) still represents all four tracking modes and emits lots.
const TRACKING_MODE_CYCLE: readonly { trackingMode: TrackingMode; strategy: InventoryStrategy }[] = [
  { trackingMode: 'standard', strategy: 'fifo' },
  { trackingMode: 'standard', strategy: 'lifo' },
  { trackingMode: 'lot_expiry', strategy: 'fefo' },
  { trackingMode: 'standard', strategy: 'fifo' },
  { trackingMode: 'lot_only', strategy: 'fifo' },
  { trackingMode: 'standard', strategy: 'lifo' },
  { trackingMode: 'lot_expiry', strategy: 'fefo' },
  { trackingMode: 'standard', strategy: 'fifo' },
  { trackingMode: 'serial', strategy: 'fifo' },
  { trackingMode: 'standard', strategy: 'lifo' },
  { trackingMode: 'standard', strategy: 'fifo' },
  { trackingMode: 'standard', strategy: 'lifo' },
  { trackingMode: 'lot_expiry', strategy: 'fefo' },
  { trackingMode: 'standard', strategy: 'fifo' },
  { trackingMode: 'lot_only', strategy: 'lifo' },
  { trackingMode: 'standard', strategy: 'lifo' },
  { trackingMode: 'lot_expiry', strategy: 'fefo' },
  { trackingMode: 'standard', strategy: 'fifo' },
  { trackingMode: 'serial', strategy: 'fifo' },
  { trackingMode: 'standard', strategy: 'lifo' },
]

function trackingForSlot(slot: number): { trackingMode: TrackingMode; strategy: InventoryStrategy } {
  const mod = ((slot % TRACKING_MODE_CYCLE.length) + TRACKING_MODE_CYCLE.length) % TRACKING_MODE_CYCLE.length
  return TRACKING_MODE_CYCLE[mod]
}

function buildVariantsAndProfiles(
  namespace: string,
  targets: ResolvedWmsTargets,
  referenceMode: WmsReferenceMode,
  linkedVariants: readonly LinkedVariantRef[] | null,
  rng: Rng,
): {
  variants: PlannedVariant[]
  profiles: PlannedProfile[]
  productLevelCount: number
} {
  const variants: PlannedVariant[] = []
  const profiles: PlannedProfile[] = []

  const uomForIndex = () => WMS_UOM_CODES[rng.weighted(UOM_WEIGHTS)]

  if (referenceMode === 'linked' && linkedVariants && linkedVariants.length > 0) {
    const productOrder: string[] = []
    const variantsByProduct = new Map<string, LinkedVariantRef[]>()
    for (const ref of linkedVariants) {
      let group = variantsByProduct.get(ref.productId)
      if (!group) {
        group = []
        variantsByProduct.set(ref.productId, group)
        productOrder.push(ref.productId)
      }
      group.push(ref)
    }

    const maxProducts = Math.min(targets.products, productOrder.length)
    const maxVariantOverrides = Math.min(Math.floor(targets.products / 2), linkedVariants.length)
    const selectedProducts = productOrder.slice(0, maxProducts)
    const maxTotalVariants = Math.max(
      selectedProducts.length,
      Math.min(linkedVariants.length, targets.products * targets.variantsPerProduct),
    )

    // Pass 1: take up to targets.variantsPerProduct per selected product so no single product starves the rest
    const activeLinkedVariants: Array<{ ref: LinkedVariantRef; productIndex: number }> = []
    const takenVariantIds = new Set<string>()
    for (let p = 0; p < selectedProducts.length && activeLinkedVariants.length < maxTotalVariants; p += 1) {
      const group = variantsByProduct.get(selectedProducts[p]) ?? []
      const takeCount = Math.min(targets.variantsPerProduct, group.length)
      for (let g = 0; g < takeCount && activeLinkedVariants.length < maxTotalVariants; g += 1) {
        activeLinkedVariants.push({ ref: group[g], productIndex: p })
        takenVariantIds.add(group[g].variantId)
      }
    }
    // Pass 2: fill any remaining capacity up to maxTotalVariants from leftover variants
    for (let p = 0; p < selectedProducts.length && activeLinkedVariants.length < maxTotalVariants; p += 1) {
      const group = variantsByProduct.get(selectedProducts[p]) ?? []
      for (const ref of group) {
        if (activeLinkedVariants.length >= maxTotalVariants) break
        if (takenVariantIds.has(ref.variantId)) continue
        activeLinkedVariants.push({ ref, productIndex: p })
        takenVariantIds.add(ref.variantId)
      }
    }

    const representedProductIndices = new Set(activeLinkedVariants.map((entry) => entry.productIndex))
    const hotVariantCutoff = Math.max(1, Math.floor(activeLinkedVariants.length * 0.1))
    const productTracking = selectedProducts.map((_, p) => ({
      ...trackingForSlot(p),
      uom: uomForIndex(),
    }))

    for (let p = 0; p < selectedProducts.length; p += 1) {
      if (!representedProductIndices.has(p)) continue
      const spec = productTracking[p]
      const isSerial = spec.trackingMode === 'serial'
      profiles.push({
        index: profiles.length,
        id: seedRecordId(namespace, 'profile', 'product', p),
        catalogProductId: selectedProducts[p],
        catalogVariantId: null,
        defaultUom: spec.uom,
        trackLot: spec.trackingMode === 'lot_expiry' || spec.trackingMode === 'lot_only',
        trackSerial: isSerial,
        trackExpiration: spec.trackingMode === 'lot_expiry',
        defaultStrategy: spec.strategy,
        reorderPoint: formatNumeric4(isSerial ? 0 : 10),
        safetyStock: formatNumeric4(isSerial ? 0 : 4),
      })
    }

    const productLevelCount = profiles.length
    let overrideCount = 0
    const firstVariantSeenForProduct = new Set<number>()

    for (let i = 0; i < activeLinkedVariants.length; i += 1) {
      const { ref, productIndex } = activeLinkedVariants[i]
      const spec = productTracking[productIndex]
      const isSerial = spec.trackingMode === 'serial'
      const isFirstOfProduct = !firstVariantSeenForProduct.has(productIndex)
      firstVariantSeenForProduct.add(productIndex)
      const wantsOverride = isFirstOfProduct && productIndex % 2 === 0 && overrideCount < maxVariantOverrides
      if (wantsOverride) {
        overrideCount += 1
        profiles.push({
          index: profiles.length,
          id: seedRecordId(namespace, 'profile', 'variant', i),
          catalogProductId: ref.productId,
          catalogVariantId: ref.variantId,
          defaultUom: spec.uom,
          trackLot: spec.trackingMode === 'lot_expiry' || spec.trackingMode === 'lot_only',
          trackSerial: isSerial,
          trackExpiration: spec.trackingMode === 'lot_expiry',
          defaultStrategy: spec.strategy,
          reorderPoint: formatNumeric4(isSerial ? 0 : 10),
          safetyStock: formatNumeric4(isSerial ? 0 : 4),
        })
      }

      variants.push({
        index: variants.length,
        productIndex,
        productId: ref.productId,
        variantId: ref.variantId,
        sku: ref.sku,
        trackingMode: spec.trackingMode,
        strategy: spec.strategy,
        defaultUom: spec.uom,
        hasVariantOverride: wantsOverride,
        lowStockTier: 'none',
        reorderPoint: isSerial ? 0 : 10,
        safetyStock: isSerial ? 0 : 4,
        isHot: i < hotVariantCutoff,
        lotStartIndex: -1,
        lotCount: 0,
      })
    }

    return { variants, profiles, productLevelCount }
  }

  // Standalone mode
  const totalVariants = targets.products * targets.variantsPerProduct
  const hotVariantCutoff = Math.max(1, Math.floor(totalVariants * 0.1))

  const productSpecs: Array<{
    productId: string
    trackingMode: TrackingMode
    strategy: InventoryStrategy
    uom: string
  }> = []

  for (let p = 0; p < targets.products; p += 1) {
    const productId = seedRecordId(namespace, 'catalog-product', p)
    const { trackingMode, strategy } = trackingForSlot(p)
    const uom = uomForIndex()
    const isSerial = trackingMode === 'serial'
    productSpecs.push({ productId, trackingMode, strategy, uom })

    profiles.push({
      index: profiles.length,
      id: seedRecordId(namespace, 'profile', 'product', p),
      catalogProductId: productId,
      catalogVariantId: null,
      defaultUom: uom,
      trackLot: trackingMode === 'lot_expiry' || trackingMode === 'lot_only',
      trackSerial: isSerial,
      trackExpiration: trackingMode === 'lot_expiry',
      defaultStrategy: strategy,
      reorderPoint: formatNumeric4(isSerial ? 0 : 10),
      safetyStock: formatNumeric4(isSerial ? 0 : 4),
    })
  }

  const productLevelCount = profiles.length

  for (let p = 0; p < targets.products; p += 1) {
    const spec = productSpecs[p]
    const isSerial = spec.trackingMode === 'serial'
    for (let v = 0; v < targets.variantsPerProduct; v += 1) {
      const varIdx = variants.length
      const variantId = seedRecordId(namespace, 'catalog-variant', p, v)
      const sku = `WMS-PERF-${String(p + 1).padStart(5, '0')}-V${v + 1}`
      const hasVariantOverride = v === 0 && p % 2 === 0

      if (hasVariantOverride) {
        profiles.push({
          index: profiles.length,
          id: seedRecordId(namespace, 'profile', 'variant', varIdx),
          catalogProductId: spec.productId,
          catalogVariantId: variantId,
          defaultUom: spec.uom,
          trackLot: spec.trackingMode === 'lot_expiry' || spec.trackingMode === 'lot_only',
          trackSerial: isSerial,
          trackExpiration: spec.trackingMode === 'lot_expiry',
          defaultStrategy: spec.strategy,
          reorderPoint: formatNumeric4(isSerial ? 0 : 10),
          safetyStock: formatNumeric4(isSerial ? 0 : 4),
        })
      }

      variants.push({
        index: varIdx,
        productIndex: p,
        productId: spec.productId,
        variantId,
        sku,
        trackingMode: spec.trackingMode,
        strategy: spec.strategy,
        defaultUom: spec.uom,
        hasVariantOverride,
        lowStockTier: 'none',
        reorderPoint: isSerial ? 0 : 10,
        safetyStock: isSerial ? 0 : 4,
        isHot: varIdx < hotVariantCutoff,
        lotStartIndex: -1,
        lotCount: 0,
      })
    }
  }

  return { variants, profiles, productLevelCount }
}

function buildLots(
  namespace: string,
  variants: PlannedVariant[],
  lotsPerTrackedVariant: number,
  anchorStartMs: number,
): PlannedLot[] {
  const lots: PlannedLot[] = []
  let expiryNonFirstSlot = 0
  let lotOnlyTailSlot = 0

  for (const variant of variants) {
    if (variant.trackingMode !== 'lot_expiry' && variant.trackingMode !== 'lot_only') continue
    variant.lotStartIndex = lots.length
    variant.lotCount = lotsPerTrackedVariant

    for (let ordinal = 0; ordinal < lotsPerTrackedVariant; ordinal += 1) {
      let status: InventoryLotStatus = 'available'
      let expiryCategory: LotExpiryCategory = 'none'
      let expiresAt: Date | null = null
      let bestBeforeAt: Date | null = null
      let manufacturedAt: Date | null = null

      if (variant.trackingMode === 'lot_expiry') {
        if (ordinal === 0) {
          // Always guarantee at least 1 normal future available lot per lot_expiry variant
          status = 'available'
          expiryCategory = 'normal'
          const daysAhead = 60 + ((variant.index * 13 + ordinal * 7) % 240)
          expiresAt = new Date(anchorStartMs + daysAhead * DAY_MS)
        } else {
          // 80-slot exact cycle across 20 lot_expiry variants (ordinals 1..4)
          const cycle = expiryNonFirstSlot % 80
          expiryNonFirstSlot += 1
          if (cycle < 23) {
            status = 'available'
            expiryCategory = 'expiringSoon'
            const daysAhead = 2 + (cycle % 26)
            expiresAt = new Date(anchorStartMs + daysAhead * DAY_MS)
          } else if (cycle < 38) {
            status = 'available'
            expiryCategory = 'pastDue'
            const daysPast = 2 + ((cycle - 23) % 25)
            expiresAt = new Date(anchorStartMs - daysPast * DAY_MS)
          } else if (cycle < 55) {
            status = 'available'
            expiryCategory = 'normal'
            const daysAhead = 45 + ((cycle - 38) * 17)
            expiresAt = new Date(anchorStartMs + daysAhead * DAY_MS)
          } else if (cycle < 70) {
            status = 'expired'
            expiryCategory = 'expired'
            const daysPast = 5 + ((cycle - 55) * 5)
            expiresAt = new Date(anchorStartMs - daysPast * DAY_MS)
          } else if (cycle < 76) {
            status = 'hold'
            expiryCategory = 'normal'
            const daysAhead = 90 + ((cycle - 70) * 20)
            expiresAt = new Date(anchorStartMs + daysAhead * DAY_MS)
          } else {
            status = 'quarantine'
            expiryCategory = 'normal'
            const daysAhead = 120 + ((cycle - 76) * 25)
            expiresAt = new Date(anchorStartMs + daysAhead * DAY_MS)
          }
        }
        bestBeforeAt = new Date(expiresAt.getTime() - 14 * DAY_MS)
        manufacturedAt = new Date(bestBeforeAt.getTime() - 90 * DAY_MS)
      } else {
        // lot_only: 50-lot cycle across 10 lot_only variants (ordinals 0..2 always available)
        if (ordinal < 3) {
          status = 'available'
        } else {
          const cycle = lotOnlyTailSlot % 20
          lotOnlyTailSlot += 1
          if (cycle < 6) {
            status = 'available'
          } else if (cycle < 15) {
            status = 'hold'
          } else {
            status = 'quarantine'
          }
        }
        expiryCategory = 'none'
        manufacturedAt = new Date(anchorStartMs - (60 + ordinal * 15) * DAY_MS)
      }

      lots.push({
        index: lots.length,
        id: seedRecordId(namespace, 'lot', variant.index, ordinal),
        variantIndex: variant.index,
        catalogVariantId: variant.variantId,
        sku: variant.sku,
        lotNumber: `LOT-${String(variant.index + 1).padStart(5, '0')}-${String(ordinal + 1).padStart(2, '0')}`,
        batchNumber: `BATCH-${String((variant.index % 997) + 1).padStart(4, '0')}-${ordinal + 1}`,
        status,
        expiryCategory,
        manufacturedAt,
        bestBeforeAt,
        expiresAt,
      })
    }
  }

  return lots
}

function pickVariantLotForReceipt(variant: PlannedVariant, lots: readonly PlannedLot[], ordinal: number): PlannedLot | null {
  if (variant.lotCount <= 0 || variant.lotStartIndex < 0) return null
  return lots[variant.lotStartIndex + (ordinal % variant.lotCount)] ?? null
}

function isLotReservableAtAnchor(lot: PlannedLot, anchorStartMs: number): boolean {
  if (lot.status !== 'available') return false
  if (lot.expiresAt && lot.expiresAt.getTime() <= anchorStartMs) return false
  return true
}

// Interleaved 20-slot cycle: 9 closed (45%), 5 received (25%), 4 in_transit (20%), 2 draft (10%).
// Spreading received/closed from index 0 ensures small-scale runs (e.g. XS --scale 0.05 -> 4 ASNs)
// include received/closed ASNs with QC-passed lines to back putaway tasks.
const ASN_STATUS_CYCLE: readonly AsnStatus[] = [
  'closed',
  'received',
  'in_transit',
  'draft',
  'closed',
  'received',
  'closed',
  'in_transit',
  'closed',
  'received',
  'closed',
  'in_transit',
  'closed',
  'draft',
  'closed',
  'received',
  'closed',
  'in_transit',
  'received',
  'closed',
]

function resolveAsnStatus(asnIndex: number): AsnStatus {
  return ASN_STATUS_CYCLE[asnIndex % ASN_STATUS_CYCLE.length]
}

function resolvePutawayStatus(taskIndex: number): PutawayTaskStatus {
  // Bijection on 0..99 (gcd(37, 100) = 1) preserving 25% open / 15% in_progress / 52% done / 8% cancelled
  // while mixing statuses even at small counts (e.g. 8 tasks at XS --scale 0.05).
  const slot = (taskIndex * 37 + 50) % 100
  if (slot < 25) return 'open' // 25%
  if (slot < 40) return 'in_progress' // 15%
  if (slot < 92) return 'done' // 52%
  return 'cancelled' // 8%
}

function resolveReservationStatusAndState(
  resIndex: number,
): { status: InventoryReservationStatus; allocationState: 'reserved' | 'allocated' } {
  const slot = resIndex % 20
  if (slot < 6) return { status: 'active', allocationState: 'reserved' } // 30%
  if (slot < 9) return { status: 'active', allocationState: 'allocated' } // 15%
  if (slot < 16) return { status: 'fulfilled', allocationState: 'allocated' } // 35%
  return { status: 'released', allocationState: 'reserved' } // 20%
}

function resolveReservationSourceType(resIndex: number): InventoryReservationSourceType {
  const slot = resIndex % 20
  if (slot < 15) return 'order' // 75%
  if (slot < 17) return 'checkout' // 10%
  if (slot < 19) return 'transfer' // 10%
  return 'manual' // 5%
}

function isTerminalOrderStatus(status: string | null): boolean {
  if (!status) return false
  const lowered = status.trim().toLowerCase()
  return lowered === 'fulfilled' || lowered === 'canceled' || lowered === 'cancelled' || lowered === 'completed'
}

export function buildWmsDatasetPlan(input: WmsGeneratorInput): WmsDatasetPlan {
  const namespace = wmsSeedNamespace({ profile: input.profile, seed: input.seed, scope: input.scope })
  const anchorStart = startOfUtcDay(input.anchor)
  const anchorStartMs = anchorStart.getTime()
  const anchorStartSec = Math.floor(anchorStartMs / 1_000)
  const historySec = input.profile.historyDays * DAY_SEC
  const hasExistingPrimaryWarehouse = input.hasExistingPrimaryWarehouse ?? false
  const owners = input.owners.length > 0
    ? [...input.owners]
    : [seedRecordId(namespace, 'placeholder-owner', 0)]
  const targets = resolveWmsTargets(input.profile, input.tier, input.scale)
  const rng = createRng(`${namespace}|plan|${input.tier}|${input.scale}`)

  // 1. Topology
  const { warehouses, activeWarehouseIndices, hotWarehouseIndices, zones, locations } = buildTopology(
    namespace,
    targets,
    hasExistingPrimaryWarehouse,
  )

  // 2. Variants & Profiles
  const { variants, profiles } = buildVariantsAndProfiles(
    namespace,
    targets,
    input.referenceMode,
    input.linkedPools?.variants ?? null,
    rng,
  )

  // Map variantId -> variant-level profile index so we can update reorderPoint/safetyStock after low-stock assignment
  const variantOverrideProfileIndex = new Map<string, number>()
  for (const profile of profiles) {
    if (profile.catalogVariantId) {
      variantOverrideProfileIndex.set(profile.catalogVariantId, profile.index)
    }
  }

  // 3. Lots
  const lots = buildLots(namespace, variants, targets.lotsPerTrackedVariant, anchorStartMs)

  // Zipf weight distribution for hot SKU skew (top 10% hot SKUs receive >= 45% of balance rows)
  const hotVariantCount = Math.max(1, Math.floor(variants.length * 0.1))
  const pickSkuIndex = (): number => {
    if (variants.length <= 1) return 0
    if (hotVariantCount < variants.length && rng.chance(0.55)) {
      return rng.zipf(hotVariantCount, 1.05)
    }
    return hotVariantCount + rng.int(0, Math.max(0, variants.length - hotVariantCount - 1))
  }

  // 4. ASNs & Receiving Lines
  const asns: PlannedAsn[] = []
  const receivingLines: PlannedReceivingLine[] = []
  const linkedVendors = input.linkedPools?.vendors ?? []
  const vendorPoolSize = Math.max(8, Math.min(200, Math.ceil(targets.asns / 4)))

  for (let asnIndex = 0; asnIndex < targets.asns; asnIndex += 1) {
    const whIdx = pickActiveWarehouse(rng, activeWarehouseIndices, hotWarehouseIndices)
    const status = resolveAsnStatus(asnIndex)
    const isReceivedOrClosed = status === 'received' || status === 'closed'
    const dayOffset = isReceivedOrClosed
      ? -rng.int(2, 90)
      : rng.int(0, 30)
    const expectedAt = new Date(anchorStartMs + dayOffset * DAY_MS + rng.int(0, 12) * 3_600_000)

    let vendorId: string | null = null
    if (asnIndex % 5 !== 4) {
      if (input.referenceMode === 'linked') {
        vendorId = linkedVendors.length > 0 ? linkedVendors[asnIndex % linkedVendors.length] : null
      } else {
        vendorId = seedRecordId(namespace, 'vendor', asnIndex % vendorPoolSize)
      }
    }

    asns.push({
      index: asnIndex,
      id: seedRecordId(namespace, 'asn', asnIndex),
      warehouseIndex: whIdx,
      vendorId,
      status,
      expectedAt,
      referenceNumber: `ASN-PERF-${String(asnIndex + 1).padStart(6, '0')}`,
      sourceKey: asnIndex % 2 === 0 ? `wms-perf:${input.seed}:asn:${asnIndex}` : null,
      notes: isReceivedOrClosed
        ? `Inbound shipment ${asnIndex + 1} processed at ${warehouses[whIdx].code}`
        : `Scheduled inbound delivery ${asnIndex + 1} for ${warehouses[whIdx].code}`,
    })
  }

  // Distribute receivingLines across ASNs (1..12 per ASN, exact sum = targets.receivingLines)
  const linesPerAsn = new Int32Array(asns.length)
  linesPerAsn.fill(1)
  let remainingLines = Math.max(0, targets.receivingLines - asns.length)
  const lineWeightRng = createRng(`${namespace}|asn-lines`)
  while (remainingLines > 0) {
    const idx = lineWeightRng.int(0, asns.length - 1)
    if (linesPerAsn[idx] >= 12) {
      // linear scan fallback when saturated
      let placed = false
      for (let probe = 0; probe < asns.length; probe += 1) {
        const cand = (idx + probe) % asns.length
        if (linesPerAsn[cand] < 12) {
          linesPerAsn[cand] += 1
          remainingLines -= 1
          placed = true
          break
        }
      }
      if (!placed) break
    } else {
      linesPerAsn[idx] += 1
      remainingLines -= 1
    }
  }

  let receivedLineCounter = 0
  let serialCounter = 1
  const nextSerial = (variantIndex: number): string => {
    const code = `SN-${String(variantIndex + 1).padStart(5, '0')}-${String(serialCounter).padStart(7, '0')}`
    serialCounter += 1
    return code
  }

  const qcPassedLineIndices: number[] = []

  for (let asnIndex = 0; asnIndex < asns.length; asnIndex += 1) {
    const asn = asns[asnIndex]
    const wh = warehouses[asn.warehouseIndex]
    const isReceivedOrClosed = asn.status === 'received' || asn.status === 'closed'
    const count = linesPerAsn[asnIndex]
    const asnExpectedSec = Math.floor(asn.expectedAt.getTime() / 1_000)

    for (let ordinal = 0; ordinal < count; ordinal += 1) {
      const lineIndex = receivingLines.length
      const variantIndex = pickSkuIndex()
      const variant = variants[variantIndex]
      const lot = pickVariantLotForReceipt(variant, lots, lineIndex)
      const isSerial = variant.trackingMode === 'serial'
      const expectedQty = isSerial ? rng.int(1, 3) : rng.int(10, 60)

      let qcStatus: 'pending' | 'passed' | 'failed' = 'pending'
      let receivedQty = 0
      let rejectionReason: string | null = null
      let appliedKeys: string[] | null = null
      let serialNumbers: string[] | null = null
      let targetStagingLocIdx: number | null = null

      if (isReceivedOrClosed) {
        const slot = receivedLineCounter % 25
        receivedLineCounter += 1
        // 23/25 = 92% passed, 2/25 = 8% failed
        const passed = slot < 23
        qcStatus = passed ? 'passed' : 'failed'
        receivedQty = expectedQty
        targetStagingLocIdx = wh.stagingLocationIndices[lineIndex % wh.stagingLocationIndices.length]
        appliedKeys = [`wms-perf:${input.seed}:rcv:${lineIndex}`]
        if (!passed) {
          rejectionReason = QC_REJECTION_REASONS[lineIndex % QC_REJECTION_REASONS.length]
        } else {
          if (isSerial) {
            serialNumbers = Array.from({ length: receivedQty }, () => nextSerial(variantIndex))
          }
          qcPassedLineIndices.push(lineIndex)
        }
      }

      const receivedAtSec = Math.min(anchorStartSec - 3_600, Math.max(anchorStartSec - historySec, asnExpectedSec))

      receivingLines.push({
        index: lineIndex,
        id: seedRecordId(namespace, 'receiving-line', lineIndex),
        asnIndex,
        warehouseIndex: asn.warehouseIndex,
        variantIndex,
        expectedQty,
        receivedQty,
        lotIndex: lot ? lot.index : null,
        lotNumber: lot ? lot.lotNumber : null,
        serialNumbers,
        qcStatus,
        targetStagingLocationIndex: targetStagingLocIdx,
        rejectionReason,
        appliedReceiveIdempotencyKeys: appliedKeys,
        receivedAtSec,
      })
    }
  }

  // 5. Putaway Tasks (backed exclusively by QC-passed receiving lines)
  const putawayTasks: PlannedPutawayTask[] = []
  const putawayByLine = new Map<number, number[]>()

  if (qcPassedLineIndices.length > 0) {
    // Expand candidate slots from QC-passed lines: serial lines expand to qty-1 per serial; non-serial lines can serve 1+ tasks
    type PutawaySourceSlot = {
      lineIndex: number
      serialNumber: string | null
      quantity: number
    }
    const slots: PutawaySourceSlot[] = []
    for (const lineIdx of qcPassedLineIndices) {
      const line = receivingLines[lineIdx]
      if (line.serialNumbers && line.serialNumbers.length > 0) {
        for (const sn of line.serialNumbers) {
          slots.push({ lineIndex: lineIdx, serialNumber: sn, quantity: 1 })
        }
      } else {
        slots.push({ lineIndex: lineIdx, serialNumber: null, quantity: line.receivedQty })
      }
    }

    const nonSerialPassedLines = qcPassedLineIndices.filter(
      (idx) => !receivingLines[idx].serialNumbers && receivingLines[idx].receivedQty >= 2,
    )
    const desiredTasks = targets.putawayTasks

    // Build exact task allocation from QC-passed lines
    const serialSlots = slots.filter((s) => s.serialNumber !== null)
    const selectedSpecs: PutawaySourceSlot[] = []

    // First include serial slots (up to 15% of desired tasks so serial putaway is well-represented without crowding)
    const maxSerialTasks = Math.min(serialSlots.length, Math.max(1, Math.floor(desiredTasks * 0.15)))
    for (let i = 0; i < maxSerialTasks; i += 1) {
      selectedSpecs.push(serialSlots[i])
    }

    // Next allocate remaining tasks across non-serial QC-passed lines, splitting line qty proportionally
    const remainingTasks = Math.max(0, desiredTasks - selectedSpecs.length)
    if (remainingTasks > 0 && nonSerialPassedLines.length > 0) {
      const tasksPerLine = new Int32Array(nonSerialPassedLines.length)
      for (let i = 0; i < remainingTasks; i += 1) {
        const pos = i % nonSerialPassedLines.length
        const line = receivingLines[nonSerialPassedLines[pos]]
        if (tasksPerLine[pos] < line.receivedQty) {
          tasksPerLine[pos] += 1
        }
      }
      for (let pos = 0; pos < nonSerialPassedLines.length; pos += 1) {
        const count = tasksPerLine[pos]
        if (count <= 0) continue
        const lineIdx = nonSerialPassedLines[pos]
        const line = receivingLines[lineIdx]
        const baseQty = Math.floor(line.receivedQty / count)
        let extra = line.receivedQty - baseQty * count
        for (let t = 0; t < count; t += 1) {
          const qty = baseQty + (extra > 0 ? 1 : 0)
          if (extra > 0) extra -= 1
          selectedSpecs.push({ lineIndex: lineIdx, serialNumber: null, quantity: qty })
        }
      }
    }

    for (let taskIndex = 0; taskIndex < selectedSpecs.length; taskIndex += 1) {
      const spec = selectedSpecs[taskIndex]
      const line = receivingLines[spec.lineIndex]
      const wh = warehouses[line.warehouseIndex]
      const status = resolvePutawayStatus(taskIndex)
      const sourceLocIdx = line.targetStagingLocationIndex ?? wh.stagingLocationIndices[0]
      const storageLocIdx = wh.storageLocationIndices[taskIndex % wh.storageLocationIndices.length]
      const targetLocIdx = status === 'open' && taskIndex % 3 === 0 ? null : storageLocIdx
      const assignedToOwnerIndex = status === 'open' ? null : taskIndex % owners.length
      const putawayKey = status === 'cancelled' ? null : `wms-perf:${input.seed}:putaway:${taskIndex}`
      const performedAtSec = Math.min(anchorStartSec - 600, line.receivedAtSec + 1_800 + (taskIndex % 7_200))

      const task: PlannedPutawayTask = {
        index: taskIndex,
        id: seedRecordId(namespace, 'putaway-task', taskIndex),
        warehouseIndex: line.warehouseIndex,
        sourceLocationIndex: sourceLocIdx,
        targetLocationIndex: targetLocIdx,
        variantIndex: line.variantIndex,
        lotIndex: line.lotIndex,
        serialNumber: spec.serialNumber,
        quantity: spec.quantity,
        status,
        assignedToOwnerIndex,
        priority: 1 + (taskIndex % 9),
        putawayKey,
        receivingLineIndex: line.index,
        asnIndex: line.asnIndex,
        performedAtSec,
        receivedAtSec: line.receivedAtSec,
      }
      putawayTasks.push(task)
      const list = putawayByLine.get(line.index)
      if (list) list.push(taskIndex)
      else putawayByLine.set(line.index, [taskIndex])
    }
  }

  // 6. Balance Buckets & Movement Ledger
  // Maintain exact lookup from bucketKey -> bucketIndex so every non-zero movement bucket maps 1:1 to a balance row.
  const buckets: PlannedBalanceBucket[] = []
  const bucketKeyToIndex = new Map<string, number>()

  const makeBucketKey = (
    whIdx: number,
    locIdx: number,
    varIdx: number,
    lotIdx: number | null,
    serialNumber: string | null,
  ): string => `${whIdx}:${locIdx}:${varIdx}:${lotIdx ?? ''}:${serialNumber ?? ''}`

  const getOrCreateBucket = (
    whIdx: number,
    locIdx: number,
    varIdx: number,
    lotIdx: number | null,
    serialNumber: string | null,
    firstReceiptSec: number,
  ): number => {
    const key = makeBucketKey(whIdx, locIdx, varIdx, lotIdx, serialNumber)
    const existing = bucketKeyToIndex.get(key)
    if (existing !== undefined) {
      if (firstReceiptSec < buckets[existing].firstReceiptSec) {
        buckets[existing].firstReceiptSec = firstReceiptSec
      }
      return existing
    }
    const idx = buckets.length
    buckets.push({
      index: idx,
      id: seedRecordId(namespace, 'balance', whIdx, locIdx, varIdx, lotIdx ?? -1, serialNumber ?? ''),
      warehouseIndex: whIdx,
      locationIndex: locIdx,
      variantIndex: varIdx,
      lotIndex: lotIdx,
      serialNumber,
      onHand: 0,
      reserved: 0,
      allocated: 0,
      firstReceiptSec,
    })
    bucketKeyToIndex.set(key, idx)
    return idx
  }

  const movements = createCompactMovementStore(Math.max(targets.movements + 256, 512))

  // 6a. Emit ASN receipt movements for ALL QC-passed receiving lines and putaway movements for ALL done tasks
  // For stock on cancelled tasks or QC-passed lines without an open/in_progress task, put it away into storage so staging only retains active open/in_progress putaway stock.
  for (const lineIdx of qcPassedLineIndices) {
    const line = receivingLines[lineIdx]
    const wh = warehouses[line.warehouseIndex]
    const stagingLocIdx = line.targetStagingLocationIndex ?? wh.stagingLocationIndices[0]
    const tasks = (putawayByLine.get(lineIdx) ?? []).map((tIdx) => putawayTasks[tIdx])
    const ownerIdx = lineIdx % owners.length

    if (line.serialNumbers && line.serialNumbers.length > 0) {
      const taskBySerial = new Map<string, PlannedPutawayTask>()
      for (const t of tasks) {
        if (t.serialNumber) taskBySerial.set(t.serialNumber, t)
      }
      for (let sIdx = 0; sIdx < line.serialNumbers.length; sIdx += 1) {
        const sn = line.serialNumbers[sIdx]
        const task = taskBySerial.get(sn)

        if (task && (task.status === 'open' || task.status === 'in_progress')) {
          const stgBucketIdx = getOrCreateBucket(
            line.warehouseIndex,
            stagingLocIdx,
            line.variantIndex,
            line.lotIndex,
            sn,
            line.receivedAtSec,
          )
          buckets[stgBucketIdx].onHand += 1
          pushMovement(movements, {
            typeCode: 0, // receipt
            warehouseIndex: line.warehouseIndex,
            locationFromIndex: -1,
            locationToIndex: stagingLocIdx,
            variantIndex: line.variantIndex,
            lotIndex: line.lotIndex ?? -1,
            bucketIndex: stgBucketIdx,
            quantity: 1,
            refTypeCode: 0, // po
            refKind: MOVEMENT_REF_KIND.receivingLine,
            refIndex: line.index,
            performedOffsetSec: line.receivedAtSec - anchorStartSec,
            receivedOffsetSec: line.receivedAtSec - anchorStartSec,
            ownerIndex: ownerIdx,
          })
        } else {
          // Put away to storage (either done task or direct move off staging for cancelled/unassigned remainder)
          const storageLocIdx =
            task?.targetLocationIndex
            ?? wh.storageLocationIndices[(lineIdx + sIdx) % wh.storageLocationIndices.length]
          const storageBucketIdx = getOrCreateBucket(
            line.warehouseIndex,
            storageLocIdx,
            line.variantIndex,
            line.lotIndex,
            sn,
            line.receivedAtSec,
          )
          buckets[storageBucketIdx].onHand += 1
          pushMovement(movements, {
            typeCode: 0, // receipt
            warehouseIndex: line.warehouseIndex,
            locationFromIndex: -1,
            locationToIndex: stagingLocIdx,
            variantIndex: line.variantIndex,
            lotIndex: line.lotIndex ?? -1,
            bucketIndex: storageBucketIdx,
            quantity: 1,
            refTypeCode: 0, // po
            refKind: MOVEMENT_REF_KIND.receivingLine,
            refIndex: line.index,
            performedOffsetSec: line.receivedAtSec - anchorStartSec,
            receivedOffsetSec: line.receivedAtSec - anchorStartSec,
            ownerIndex: ownerIdx,
          })
          const putawaySec = task ? task.performedAtSec : Math.min(anchorStartSec - 300, line.receivedAtSec + 1_800)
          pushMovement(movements, {
            typeCode: 1, // putaway
            warehouseIndex: line.warehouseIndex,
            locationFromIndex: stagingLocIdx,
            locationToIndex: storageLocIdx,
            variantIndex: line.variantIndex,
            lotIndex: line.lotIndex ?? -1,
            bucketIndex: storageBucketIdx,
            quantity: 1,
            refTypeCode: 3, // manual
            refKind: task ? MOVEMENT_REF_KIND.putawayTask : MOVEMENT_REF_KIND.synthetic,
            refIndex: task ? task.index : lineIdx,
            performedOffsetSec: putawaySec - anchorStartSec,
            receivedOffsetSec: line.receivedAtSec - anchorStartSec,
            ownerIndex: task?.assignedToOwnerIndex ?? ownerIdx,
          })
        }
      }
    } else {
      // Non-serial QC-passed receiving line: 1 receipt movement into staging
      let openQty = 0
      let putawayQty = 0
      for (const task of tasks) {
        if (task.status === 'open' || task.status === 'in_progress') {
          openQty += task.quantity
        }
      }
      // Emit single receipt movement for line.receivedQty into staging
      const stgBucketIdx =
        openQty > 0
          ? getOrCreateBucket(
              line.warehouseIndex,
              stagingLocIdx,
              line.variantIndex,
              line.lotIndex,
              null,
              line.receivedAtSec,
            )
          : -1
      if (stgBucketIdx >= 0) {
        buckets[stgBucketIdx].onHand += line.receivedQty
      }
      pushMovement(movements, {
        typeCode: 0, // receipt
        warehouseIndex: line.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: stagingLocIdx,
        variantIndex: line.variantIndex,
        lotIndex: line.lotIndex ?? -1,
        bucketIndex: stgBucketIdx,
        quantity: line.receivedQty,
        refTypeCode: 0, // po
        refKind: MOVEMENT_REF_KIND.receivingLine,
        refIndex: line.index,
        performedOffsetSec: line.receivedAtSec - anchorStartSec,
        receivedOffsetSec: line.receivedAtSec - anchorStartSec,
        ownerIndex: ownerIdx,
      })

      // Emit putaway movements for done tasks
      for (const task of tasks) {
        if (task.status !== 'done') continue
        const targetLocIdx = task.targetLocationIndex ?? wh.storageLocationIndices[task.index % wh.storageLocationIndices.length]
        const storageBucketIdx = getOrCreateBucket(
          line.warehouseIndex,
          targetLocIdx,
          line.variantIndex,
          line.lotIndex,
          null,
          line.receivedAtSec,
        )
        buckets[storageBucketIdx].onHand += task.quantity
        if (stgBucketIdx >= 0) {
          buckets[stgBucketIdx].onHand -= task.quantity
        }
        putawayQty += task.quantity
        pushMovement(movements, {
          typeCode: 1, // putaway
          warehouseIndex: line.warehouseIndex,
          locationFromIndex: stagingLocIdx,
          locationToIndex: targetLocIdx,
          variantIndex: line.variantIndex,
          lotIndex: line.lotIndex ?? -1,
          bucketIndex: storageBucketIdx,
          quantity: task.quantity,
          refTypeCode: 3, // manual
          refKind: MOVEMENT_REF_KIND.putawayTask,
          refIndex: task.index,
          performedOffsetSec: task.performedAtSec - anchorStartSec,
          receivedOffsetSec: line.receivedAtSec - anchorStartSec,
          ownerIndex: task.assignedToOwnerIndex ?? ownerIdx,
        })
      }

      // Move any remainder (cancelled tasks or unallocated line qty) off staging to storage so staging holds ONLY open/in_progress putaway stock
      const remainderToClear = line.receivedQty - openQty - putawayQty
      if (remainderToClear > 0) {
        const targetLocIdx = wh.storageLocationIndices[lineIdx % wh.storageLocationIndices.length]
        const storageBucketIdx = getOrCreateBucket(
          line.warehouseIndex,
          targetLocIdx,
          line.variantIndex,
          line.lotIndex,
          null,
          line.receivedAtSec,
        )
        buckets[storageBucketIdx].onHand += remainderToClear
        if (stgBucketIdx >= 0) {
          buckets[stgBucketIdx].onHand -= remainderToClear
        }
        const putawaySec = Math.min(anchorStartSec - 300, line.receivedAtSec + 3_600)
        pushMovement(movements, {
          typeCode: 1, // putaway
          warehouseIndex: line.warehouseIndex,
          locationFromIndex: stagingLocIdx,
          locationToIndex: targetLocIdx,
          variantIndex: line.variantIndex,
          lotIndex: line.lotIndex ?? -1,
          bucketIndex: storageBucketIdx,
          quantity: remainderToClear,
          refTypeCode: 3, // manual
          refKind: MOVEMENT_REF_KIND.synthetic,
          refIndex: lineIdx,
          performedOffsetSec: putawaySec - anchorStartSec,
          receivedOffsetSec: line.receivedAtSec - anchorStartSec,
          ownerIndex: ownerIdx,
        })
      }
    }
  }

  // 6b. Plan remaining storage balance buckets up to targets.balances
  // Priority 1: ensure every expiringSoon and pastDue lot has a positive reservable storage bucket (for dashboard KPIs)
  const priorityLots = lots.filter((l) => l.expiryCategory === 'expiringSoon' || l.expiryCategory === 'pastDue')
  const newlyPlannedStorageBuckets: number[] = []

  const addPlannedStorageBucket = (
    whIdx: number,
    locIdx: number,
    varIdx: number,
    lotIdx: number | null,
    serialNumber: string | null,
    receiptSec: number,
  ): number | null => {
    const key = makeBucketKey(whIdx, locIdx, varIdx, lotIdx, serialNumber)
    if (bucketKeyToIndex.has(key)) return null
    const idx = getOrCreateBucket(whIdx, locIdx, varIdx, lotIdx, serialNumber, receiptSec)
    newlyPlannedStorageBuckets.push(idx)
    return idx
  }

  for (let i = 0; i < priorityLots.length && buckets.length < targets.balances; i += 1) {
    const lot = priorityLots[i]
    const whIdx = pickActiveWarehouse(rng, activeWarehouseIndices, hotWarehouseIndices)
    const wh = warehouses[whIdx]
    const locIdx = wh.storageLocationIndices[rng.zipf(wh.storageLocationIndices.length, 1.1)]
    const receiptSec = anchorStartSec - rng.int(5, 120) * DAY_SEC
    addPlannedStorageBucket(whIdx, locIdx, lot.variantIndex, lot.index, null, receiptSec)
  }

  // Priority 2: ensure every active variant (especially variant-override variants for low-stock KPIs) gets >= 1 reservable bucket
  const variantsWithStorage = new Set<number>()
  for (const b of buckets) {
    if (locations[b.locationIndex].isReservable) variantsWithStorage.add(b.variantIndex)
  }
  for (let v = 0; v < variants.length && buckets.length < targets.balances; v += 1) {
    if (variantsWithStorage.has(v)) continue
    const variant = variants[v]
    const whIdx = pickActiveWarehouse(rng, activeWarehouseIndices, hotWarehouseIndices)
    const wh = warehouses[whIdx]
    const locIdx = wh.storageLocationIndices[rng.zipf(wh.storageLocationIndices.length, 1.1)]
    const lot = variant.lotCount > 0 ? lots[variant.lotStartIndex] : null // ordinal 0 is always eligible available!
    const serial = variant.trackingMode === 'serial' ? nextSerial(v) : null
    const receiptSec = anchorStartSec - rng.int(10, 170) * DAY_SEC
    if (addPlannedStorageBucket(whIdx, locIdx, v, lot ? lot.index : null, serial, receiptSec) !== null) {
      variantsWithStorage.add(v)
    }
  }

  // Priority 3: fill remaining balance slots up to targets.balances with Zipf SKU skew (top 10% hot SKUs >= 45%)
  const bucketCountByVariant = new Int32Array(variants.length)
  for (const b of buckets) bucketCountByVariant[b.variantIndex] += 1

  let fillAttempts = 0
  const maxFillAttempts = Math.max(10_000, targets.balances * 20)
  while (buckets.length < targets.balances && fillAttempts < maxFillAttempts) {
    fillAttempts += 1
    // Keep top 10% hot SKUs holding ~50% of balance rows (comfortably >= 45% even after base coverage)
    let varIdx: number
    if (hotVariantCount < variants.length && rng.chance(0.68)) {
      varIdx = rng.zipf(hotVariantCount, 0.85)
    } else {
      varIdx = rng.int(0, variants.length - 1)
    }

    const variant = variants[varIdx]
    const whIdx = pickActiveWarehouse(rng, activeWarehouseIndices, hotWarehouseIndices)
    const wh = warehouses[whIdx]
    const locIdx = wh.storageLocationIndices[rng.zipf(wh.storageLocationIndices.length, 1.05)]
    const lotIdx =
      variant.lotCount > 0
        ? variant.lotStartIndex + rng.int(0, variant.lotCount - 1)
        : null
    const serial = variant.trackingMode === 'serial' ? nextSerial(varIdx) : null
    const receiptSec = anchorStartSec - rng.int(1, input.profile.historyDays) * DAY_SEC
    const created = addPlannedStorageBucket(whIdx, locIdx, varIdx, lotIdx, serial, receiptSec)
    if (created !== null) {
      bucketCountByVariant[varIdx] += 1
    }
  }

  // 6c. Assign exact Low-Stock tiers (5% below_safety, 12% cumulative below_reorder) over active (variant, warehouse) pairs
  // Drawn exclusively from non-serial variants with a variant-level override profile so standalone & linked dashboards both see exact counts!
  const pairCountByVariant = new Map<number, Set<number>>()
  for (const b of buckets) {
    if (!locations[b.locationIndex].isReservable) continue
    let whSet = pairCountByVariant.get(b.variantIndex)
    if (!whSet) {
      whSet = new Set<number>()
      pairCountByVariant.set(b.variantIndex, whSet)
    }
    whSet.add(b.warehouseIndex)
  }

  let totalActivePairs = 0
  for (const whSet of pairCountByVariant.values()) totalActivePairs += whSet.size

  const targetCriticalPairs = Math.max(1, Math.round(totalActivePairs * 0.05))
  const targetLowPairs = Math.max(targetCriticalPairs + 1, Math.round(totalActivePairs * 0.12))

  // Prefer override variants with zero existing ASN on-hand so their stock can be sized cleanly
  const asnStockedVariants = new Set<number>()
  for (const b of buckets) {
    if (b.onHand > 0 && locations[b.locationIndex].isReservable) asnStockedVariants.add(b.variantIndex)
  }

  const eligibleOverrideVariants = variants
    .filter((v) => v.hasVariantOverride && v.trackingMode !== 'serial' && (pairCountByVariant.get(v.index)?.size ?? 0) > 0)
    .sort((left, right) => {
      const leftClean = asnStockedVariants.has(left.index) ? 1 : 0
      const rightClean = asnStockedVariants.has(right.index) ? 1 : 0
      if (leftClean !== rightClean) return leftClean - rightClean
      return left.index - right.index
    })

  // Always reserve at least 1 non-serial variant with storage buckets as healthy ('none')
  // so single-variant linked pools still produce healthy stock, movements, and active reservations.
  const totalNonSerialVariantsWithStorage = variants.filter(
    (v) => v.trackingMode !== 'serial' && (pairCountByVariant.get(v.index)?.size ?? 0) > 0,
  ).length
  let remainingHealthyNonSerial = totalNonSerialVariantsWithStorage

  let assignedCriticalPairs = 0
  let assignedLowPairs = 0
  for (const variant of eligibleOverrideVariants) {
    if (remainingHealthyNonSerial <= 1) break
    const pairs = pairCountByVariant.get(variant.index)?.size ?? 0
    if (pairs === 0) continue
    if (assignedCriticalPairs < targetCriticalPairs) {
      variant.lowStockTier = 'below_safety'
      variant.reorderPoint = 40
      variant.safetyStock = 15
      assignedCriticalPairs += pairs
      assignedLowPairs += pairs
      remainingHealthyNonSerial -= 1
      const profIdx = variantOverrideProfileIndex.get(variant.variantId)
      if (profIdx !== undefined) {
        profiles[profIdx].reorderPoint = formatNumeric4(40)
        profiles[profIdx].safetyStock = formatNumeric4(15)
      }
    } else if (assignedLowPairs < targetLowPairs) {
      variant.lowStockTier = 'below_reorder'
      variant.reorderPoint = 40
      variant.safetyStock = 15
      assignedLowPairs += pairs
      remainingHealthyNonSerial -= 1
      const profIdx = variantOverrideProfileIndex.get(variant.variantId)
      if (profIdx !== undefined) {
        profiles[profIdx].reorderPoint = formatNumeric4(40)
        profiles[profIdx].safetyStock = formatNumeric4(15)
      }
    } else {
      break
    }
  }

  // Group newly planned storage buckets by (variantIndex, warehouseIndex) to size low-stock totals accurately
  const existingReservableOnHand = new Map<string, number>()
  const plannedBucketsByVarWh = new Map<string, number[]>()
  for (const b of buckets) {
    if (!locations[b.locationIndex].isReservable) continue
    const key = `${b.variantIndex}:${b.warehouseIndex}`
    if (b.onHand > 0) {
      existingReservableOnHand.set(key, (existingReservableOnHand.get(key) ?? 0) + b.onHand)
    } else {
      const list = plannedBucketsByVarWh.get(key)
      if (list) list.push(b.index)
      else plannedBucketsByVarWh.set(key, [b.index])
    }
  }

  // Compute movement type quotas to hit exact targets.movements & spec percentages:
  // receipt 32%, putaway 18%, pick+pack+ship 28% (9%+9%+10%), transfer 10%, adjust 4%, cycle_count 4%, return_receive 4%
  const targetMovements = Math.max(targets.movements, movements.length + newlyPlannedStorageBuckets.length)
  const targetReceiptCount = Math.round(targetMovements * 0.32)
  const targetPutawayCount = Math.round(targetMovements * 0.18)
  const targetPickPackChainCount = Math.round((targetMovements * 0.27) / 3) // 9% pick + 9% pack + 9% ship
  const targetDirectShipCount = Math.max(1, Math.round(targetMovements * 0.28) - targetPickPackChainCount * 3)
  const targetTransferCount = Math.round(targetMovements * 0.1)
  const targetAdjustCount = Math.round(targetMovements * 0.04)
  const targetCycleCountCount = Math.round(targetMovements * 0.04)
  const targetReturnReceiveCount = Math.round(targetMovements * 0.04)

  let receiptCount = 0
  let putawayCount = 0
  for (let i = 0; i < movements.length; i += 1) {
    if (movements.typeCode[i] === 0) receiptCount += 1
    else if (movements.typeCode[i] === 1) putawayCount += 1
  }

  // 6d. Stock every newly planned storage bucket with an initial receipt (or receipt->staging + putaway->storage while putaway quota remains)
  let syntheticRefSeq = 0
  const bucketReceiptQty = new Int32Array(buckets.length)
  for (const [vwKey, bucketIndices] of plannedBucketsByVarWh.entries()) {
    const [varStr] = vwKey.split(':')
    const variant = variants[Number(varStr)]
    const already = existingReservableOnHand.get(vwKey) ?? 0
    if (variant.trackingMode === 'serial') {
      for (const bIdx of bucketIndices) bucketReceiptQty[bIdx] = 1
    } else if (variant.lowStockTier === 'below_safety') {
      const desiredTotal = Math.max(bucketIndices.length, Math.min(12, Math.max(4, 10 - already)))
      const perBucket = Math.max(1, Math.floor(desiredTotal / bucketIndices.length))
      for (const bIdx of bucketIndices) bucketReceiptQty[bIdx] = perBucket
      // If existing ASN stock pushed this variant above safetyStock, bump its profile thresholds so it truly stays below_safety
      const actualTotal = already + perBucket * bucketIndices.length
      if (actualTotal > variant.safetyStock) {
        const newSafety = actualTotal + 5
        const newReorder = newSafety + 20
        variant.safetyStock = newSafety
        variant.reorderPoint = newReorder
        const profIdx = variantOverrideProfileIndex.get(variant.variantId)
        if (profIdx !== undefined) {
          profiles[profIdx].safetyStock = formatNumeric4(newSafety)
          profiles[profIdx].reorderPoint = formatNumeric4(newReorder)
        }
      }
    } else if (variant.lowStockTier === 'below_reorder') {
      const desiredTotal = Math.max(bucketIndices.length * 2, Math.min(34, Math.max(18, 26 - already)))
      const perBucket = Math.max(1, Math.floor(desiredTotal / bucketIndices.length))
      for (const bIdx of bucketIndices) bucketReceiptQty[bIdx] = perBucket
      const actualTotal = already + perBucket * bucketIndices.length
      if (actualTotal <= variant.safetyStock || actualTotal > variant.reorderPoint) {
        const newSafety = Math.max(4, actualTotal - 8)
        const newReorder = actualTotal + 12
        variant.safetyStock = newSafety
        variant.reorderPoint = newReorder
        const profIdx = variantOverrideProfileIndex.get(variant.variantId)
        if (profIdx !== undefined) {
          profiles[profIdx].safetyStock = formatNumeric4(newSafety)
          profiles[profIdx].reorderPoint = formatNumeric4(newReorder)
        }
      }
    } else {
      // Healthy stock: generous initial receipt (120..300) so outbound churn & reservations stay well above reorderPoint=10
      for (const bIdx of bucketIndices) {
        bucketReceiptQty[bIdx] = rng.int(120, 300)
      }
    }
  }

  for (let i = 0; i < newlyPlannedStorageBuckets.length; i += 1) {
    const bIdx = newlyPlannedStorageBuckets[i]
    const bucket = buckets[bIdx]
    const qty = Math.max(1, bucketReceiptQty[bIdx])
    const wh = warehouses[bucket.warehouseIndex]
    const ownerIdx = i % owners.length
    const receivedOffset = bucket.firstReceiptSec - anchorStartSec
    const usePutawayPair = putawayCount < targetPutawayCount && receiptCount < targetReceiptCount

    bucket.onHand += qty
    if (usePutawayPair) {
      const stagingLocIdx = wh.stagingLocationIndices[i % wh.stagingLocationIndices.length]
      const putawayOffset = Math.min(-300, receivedOffset + 1_800)
      pushMovement(movements, {
        typeCode: 0, // receipt
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: stagingLocIdx,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 0, // po
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: receivedOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: ownerIdx,
      })
      pushMovement(movements, {
        typeCode: 1, // putaway
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: stagingLocIdx,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 3, // manual
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: putawayOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: ownerIdx,
      })
      syntheticRefSeq += 1
      receiptCount += 1
      putawayCount += 1
    } else {
      pushMovement(movements, {
        typeCode: 0, // receipt direct to storage
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 0, // po
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: receivedOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: ownerIdx,
      })
      syntheticRefSeq += 1
      receiptCount += 1
    }
  }

  // Top up any ASN-only healthy non-serial storage buckets so healthy (variant, warehouse) pairs
  // never accidentally fall at or below reorderPoint=10 (especially in linked mode).
  for (const b of buckets) {
    if (!locations[b.locationIndex].isReservable) continue
    const variant = variants[b.variantIndex]
    if (variant.trackingMode === 'serial' || variant.lowStockTier !== 'none') continue
    if (b.onHand > 25) continue
    const topUpQty = rng.int(100, 160)
    const receivedOffset = b.firstReceiptSec - anchorStartSec
    b.onHand += topUpQty
    pushMovement(movements, {
      typeCode: 0, // receipt
      warehouseIndex: b.warehouseIndex,
      locationFromIndex: -1,
      locationToIndex: b.locationIndex,
      variantIndex: b.variantIndex,
      lotIndex: b.lotIndex ?? -1,
      bucketIndex: b.index,
      quantity: topUpQty,
      refTypeCode: 0, // po
      refKind: MOVEMENT_REF_KIND.synthetic,
      refIndex: syntheticRefSeq,
      performedOffsetSec: receivedOffset,
      receivedOffsetSec: receivedOffset,
      ownerIndex: b.index % owners.length,
    })
    syntheticRefSeq += 1
    receiptCount += 1
  }

  // Reconcile low-stock profile thresholds against actual seeded reservable on-hand per (variant, warehouse)
  // so variants that received ASN stock stay strictly inside their assigned low-stock band.
  const reservableOnHandByVariantWh = new Map<number, Map<number, number>>()
  for (const b of buckets) {
    if (!locations[b.locationIndex].isReservable) continue
    let whMap = reservableOnHandByVariantWh.get(b.variantIndex)
    if (!whMap) {
      whMap = new Map<number, number>()
      reservableOnHandByVariantWh.set(b.variantIndex, whMap)
    }
    whMap.set(b.warehouseIndex, (whMap.get(b.warehouseIndex) ?? 0) + b.onHand)
  }
  for (const variant of variants) {
    if (variant.lowStockTier === 'none') continue
    const whMap = reservableOnHandByVariantWh.get(variant.index)
    if (!whMap || whMap.size === 0) continue
    let minOnHand = Infinity
    let maxOnHand = 0
    for (const qty of whMap.values()) {
      if (qty < minOnHand) minOnHand = qty
      if (qty > maxOnHand) maxOnHand = qty
    }
    const profIdx = variantOverrideProfileIndex.get(variant.variantId)
    if (variant.lowStockTier === 'below_safety') {
      const nextSafety = Math.max(variant.safetyStock, maxOnHand + 2)
      const nextReorder = Math.max(variant.reorderPoint, nextSafety + 15)
      variant.safetyStock = nextSafety
      variant.reorderPoint = nextReorder
      if (profIdx !== undefined) {
        profiles[profIdx].safetyStock = formatNumeric4(nextSafety)
        profiles[profIdx].reorderPoint = formatNumeric4(nextReorder)
      }
    } else if (variant.lowStockTier === 'below_reorder') {
      const nextSafety = Math.max(1, Math.min(variant.safetyStock, minOnHand - 1))
      const nextReorder = Math.max(variant.reorderPoint, maxOnHand + 5, nextSafety + 5)
      variant.safetyStock = nextSafety
      variant.reorderPoint = nextReorder
      if (profIdx !== undefined) {
        profiles[profIdx].safetyStock = formatNumeric4(nextSafety)
        profiles[profIdx].reorderPoint = formatNumeric4(nextReorder)
      }
    }
  }

  // 7. Sales Order Warehouse Assignments (build before SO-referenced pick/pack/ship movements so order IDs align!)
  const assignments: PlannedSalesOrderAssignment[] = []
  const linkedOrders: readonly LinkedOrderRef[] = input.linkedPools?.orders ?? []
  const assignmentCount =
    input.referenceMode === 'linked' && linkedOrders.length > 0
      ? Math.min(targets.salesOrderAssignments, linkedOrders.length)
      : targets.salesOrderAssignments

  const activeOrderAssignmentIndices: number[] = []
  const terminalOrderAssignmentIndices: number[] = []
  const assignmentsByWarehouse = new Map<number, number[]>()

  for (let aIdx = 0; aIdx < assignmentCount; aIdx += 1) {
    const whIdx = pickActiveWarehouse(rng, activeWarehouseIndices, hotWarehouseIndices)
    const linkedOrder = input.referenceMode === 'linked' ? linkedOrders[aIdx] : null
    const salesOrderId = linkedOrder ? linkedOrder.orderId : seedRecordId(namespace, 'sales-order', aIdx)
    const createdAt = new Date(anchorStartMs - rng.int(0, 60) * DAY_MS + rng.int(0, 86_000) * 1_000)
    assignments.push({
      index: aIdx,
      id: seedRecordId(namespace, 'sowa', aIdx),
      salesOrderId,
      warehouseIndex: whIdx,
      assignedByOwnerIndex: aIdx % owners.length,
      notes: `Assigned ${warehouses[whIdx].code} for perf fulfillment`,
      createdAt,
    })

    if (linkedOrder) {
      if (isTerminalOrderStatus(linkedOrder.status)) terminalOrderAssignmentIndices.push(aIdx)
      else activeOrderAssignmentIndices.push(aIdx)
    } else {
      if (aIdx % 2 === 0) activeOrderAssignmentIndices.push(aIdx)
      else terminalOrderAssignmentIndices.push(aIdx)
    }

    const whList = assignmentsByWarehouse.get(whIdx)
    if (whList) whList.push(aIdx)
    else assignmentsByWarehouse.set(whIdx, [aIdx])
  }

  // Collect healthy non-serial storage buckets eligible for extra ledger churn (never touching serial or low-stock buckets)
  const healthyStorageBuckets: number[] = []
  const retStorageBuckets: number[] = []
  const bucketsByWhVarLot = new Map<string, number[]>()

  for (const b of buckets) {
    const loc = locations[b.locationIndex]
    const variant = variants[b.variantIndex]
    if (!loc.isReservable || variant.trackingMode === 'serial' || variant.lowStockTier !== 'none') continue
    healthyStorageBuckets.push(b.index)
    if (loc.isRetZone) retStorageBuckets.push(b.index)
    const groupKey = `${b.warehouseIndex}:${b.variantIndex}:${b.lotIndex ?? ''}`
    const group = bucketsByWhVarLot.get(groupKey)
    if (group) group.push(b.index)
    else bucketsByWhVarLot.set(groupKey, [b.index])
  }

  // Build transfer pairs (two distinct healthy storage buckets sharing warehouse + variant + lot)
  const transferPairs: Array<[number, number]> = []
  for (const group of bucketsByWhVarLot.values()) {
    if (group.length >= 2) {
      for (let i = 0; i + 1 < group.length; i += 1) {
        transferPairs.push([group[i], group[i + 1]])
      }
    }
  }

  // Fallback helper for movement timestamp: ~4% on anchor day (for todaysMoves KPI), rest across 180d history.
  // Cap anchor-day offset at 78_000 (< 82_800 - 1_800) so follow-up putaway/pack/ship offsets never invert order.
  let movementSeq = 0
  const pickMovementTimeOffset = (minOffsetSec: number, maxOffsetSec: number): number => {
    movementSeq += 1
    if (movementSeq % 25 === 0) {
      return rng.int(60, 78_000)
    }
    const low = Math.min(minOffsetSec, maxOffsetSec)
    const high = Math.max(minOffsetSec, maxOffsetSec)
    return rng.int(low, high)
  }

  const gcd = (a: number, b: number): number => {
    let x = Math.abs(a)
    let y = Math.abs(b)
    while (y !== 0) {
      const t = x % y
      x = y
      y = t
    }
    return x || 1
  }
  const coprimeStride = (length: number, preferred: number): number => {
    if (length <= 1) return 1
    let candidate = Math.max(1, preferred % length)
    while (gcd(candidate, length) !== 1) {
      candidate = (candidate + 1) % length || 1
    }
    return candidate
  }

  // 6e. Fill remaining receipt + putaway pairs to reach targetPutawayCount & targetReceiptCount
  if (healthyStorageBuckets.length > 0) {
    let cursor = 0
    while (putawayCount < targetPutawayCount) {
      const bIdx = healthyStorageBuckets[cursor % healthyStorageBuckets.length]
      cursor += 1
      const bucket = buckets[bIdx]
      const wh = warehouses[bucket.warehouseIndex]
      const stagingLocIdx = wh.stagingLocationIndices[cursor % wh.stagingLocationIndices.length]
      const qty = rng.int(10, 40)
      const receivedOffset = pickMovementTimeOffset(-historySec, -7_200)
      const putawayOffset = Math.min(82_800, receivedOffset + 1_800)
      const ownerIdx = cursor % owners.length

      bucket.onHand += qty
      if (receivedOffset + anchorStartSec < bucket.firstReceiptSec) {
        bucket.firstReceiptSec = receivedOffset + anchorStartSec
      }
      pushMovement(movements, {
        typeCode: 0, // receipt
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: stagingLocIdx,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 0, // po
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: receivedOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: ownerIdx,
      })
      pushMovement(movements, {
        typeCode: 1, // putaway
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: stagingLocIdx,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 3, // manual
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: putawayOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: ownerIdx,
      })
      syntheticRefSeq += 1
      receiptCount += 1
      putawayCount += 1
    }

    // Remaining direct receipts up to targetReceiptCount
    while (receiptCount < targetReceiptCount) {
      const bIdx = healthyStorageBuckets[cursor % healthyStorageBuckets.length]
      cursor += 1
      const bucket = buckets[bIdx]
      const qty = rng.int(15, 50)
      const receivedOffset = pickMovementTimeOffset(-historySec, -3_600)
      const ownerIdx = cursor % owners.length

      bucket.onHand += qty
      if (receivedOffset + anchorStartSec < bucket.firstReceiptSec) {
        bucket.firstReceiptSec = receivedOffset + anchorStartSec
      }
      pushMovement(movements, {
        typeCode: 0, // receipt
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 0, // po
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: receivedOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: ownerIdx,
      })
      syntheticRefSeq += 1
      receiptCount += 1
    }

    // 6f. Emit pick -> pack -> ship 3-step fulfillment chains (no triple deduction; staging & dock net to 0)
    const minRetainedHealthy = 40
    const pickStride = coprimeStride(healthyStorageBuckets.length, 7)
    for (let c = 0; c < targetPickPackChainCount; c += 1) {
      const bIdx = healthyStorageBuckets[(c * pickStride) % healthyStorageBuckets.length]
      const bucket = buckets[bIdx]
      const avail = bucket.onHand - minRetainedHealthy
      const qty = avail >= 10 ? rng.int(2, Math.min(12, avail)) : avail >= 1 ? 1 : 0
      if (qty <= 0) continue

      const wh = warehouses[bucket.warehouseIndex]
      const stagingLocIdx = wh.stagingLocationIndices[c % wh.stagingLocationIndices.length]
      const dockLocIdx = wh.dockLocationIndices[c % wh.dockLocationIndices.length]
      const whAssignments = assignmentsByWarehouse.get(bucket.warehouseIndex)
      const orderAssignIdx = whAssignments?.length
        ? whAssignments[c % whAssignments.length]
        : c % Math.max(1, assignments.length)
      const baseReceivedOffset = bucket.firstReceiptSec - anchorStartSec
      const pickOffset = pickMovementTimeOffset(Math.max(baseReceivedOffset + 600, -historySec), -3_600)
      const packOffset = Math.min(82_800, pickOffset + 600)
      const shipOffset = Math.min(82_800, packOffset + 600)
      const ownerIdx = c % owners.length

      bucket.onHand -= qty
      // pick: storage -> staging
      pushMovement(movements, {
        typeCode: 2, // pick
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: bucket.locationIndex,
        locationToIndex: stagingLocIdx,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 1, // so
        refKind: MOVEMENT_REF_KIND.salesOrderAssignment,
        refIndex: orderAssignIdx,
        performedOffsetSec: pickOffset,
        receivedOffsetSec: baseReceivedOffset,
        ownerIndex: ownerIdx,
      })
      // pack: staging -> dock
      pushMovement(movements, {
        typeCode: 3, // pack
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: stagingLocIdx,
        locationToIndex: dockLocIdx,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 1, // so
        refKind: MOVEMENT_REF_KIND.salesOrderAssignment,
        refIndex: orderAssignIdx,
        performedOffsetSec: packOffset,
        receivedOffsetSec: baseReceivedOffset,
        ownerIndex: ownerIdx,
      })
      // ship: dock -> null (outbound deducted once!)
      pushMovement(movements, {
        typeCode: 4, // ship
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: dockLocIdx,
        locationToIndex: -1,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 1, // so
        refKind: MOVEMENT_REF_KIND.salesOrderAssignment,
        refIndex: orderAssignIdx,
        performedOffsetSec: shipOffset,
        receivedOffsetSec: baseReceivedOffset,
        ownerIndex: ownerIdx,
      })
    }

    // Direct ships (storage -> null)
    const shipStride = coprimeStride(healthyStorageBuckets.length, 11)
    for (let d = 0; d < targetDirectShipCount; d += 1) {
      const bIdx = healthyStorageBuckets[(d * shipStride + 3) % healthyStorageBuckets.length]
      const bucket = buckets[bIdx]
      const avail = bucket.onHand - minRetainedHealthy
      const qty = avail >= 5 ? rng.int(1, Math.min(8, avail)) : avail >= 1 ? 1 : 0
      if (qty <= 0) continue

      const whAssignments = assignmentsByWarehouse.get(bucket.warehouseIndex)
      const orderAssignIdx = whAssignments?.length
        ? whAssignments[d % whAssignments.length]
        : d % Math.max(1, assignments.length)
      const baseReceivedOffset = bucket.firstReceiptSec - anchorStartSec
      const shipOffset = pickMovementTimeOffset(Math.max(baseReceivedOffset + 600, -historySec), -1_800)

      bucket.onHand -= qty
      pushMovement(movements, {
        typeCode: 4, // ship
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: bucket.locationIndex,
        locationToIndex: -1,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 1, // so
        refKind: MOVEMENT_REF_KIND.salesOrderAssignment,
        refIndex: orderAssignIdx,
        performedOffsetSec: shipOffset,
        receivedOffsetSec: baseReceivedOffset,
        ownerIndex: d % owners.length,
      })
    }

    // 6g. Transfers (storage A -> storage B, both existing buckets for same wh/variant/lot)
    if (transferPairs.length > 0) {
      for (let t = 0; t < targetTransferCount; t += 1) {
        const [fromIdx, toIdx] = transferPairs[t % transferPairs.length]
        const fromBucket = buckets[fromIdx]
        const toBucket = buckets[toIdx]
        const avail = fromBucket.onHand - minRetainedHealthy
        const qty = avail >= 5 ? rng.int(1, Math.min(6, avail)) : 0
        if (qty <= 0) {
          // Reverse direction if toBucket has plenty
          const revAvail = toBucket.onHand - minRetainedHealthy
          if (revAvail < 2) continue
          const revQty = rng.int(1, Math.min(6, revAvail))
          const baseReceivedOffset = toBucket.firstReceiptSec - anchorStartSec
          const xferOffset = pickMovementTimeOffset(Math.max(baseReceivedOffset + 600, -historySec), -1_800)
          toBucket.onHand -= revQty
          fromBucket.onHand += revQty
          pushMovement(movements, {
            typeCode: 5, // transfer
            warehouseIndex: toBucket.warehouseIndex,
            locationFromIndex: toBucket.locationIndex,
            locationToIndex: fromBucket.locationIndex,
            variantIndex: toBucket.variantIndex,
            lotIndex: toBucket.lotIndex ?? -1,
            bucketIndex: toIdx,
            quantity: revQty,
            refTypeCode: 2, // transfer
            refKind: MOVEMENT_REF_KIND.synthetic,
            refIndex: syntheticRefSeq,
            performedOffsetSec: xferOffset,
            receivedOffsetSec: baseReceivedOffset,
            ownerIndex: t % owners.length,
          })
          syntheticRefSeq += 1
          continue
        }
        const baseReceivedOffset = fromBucket.firstReceiptSec - anchorStartSec
        const xferOffset = pickMovementTimeOffset(Math.max(baseReceivedOffset + 600, -historySec), -1_800)
        fromBucket.onHand -= qty
        toBucket.onHand += qty
        pushMovement(movements, {
          typeCode: 5, // transfer
          warehouseIndex: fromBucket.warehouseIndex,
          locationFromIndex: fromBucket.locationIndex,
          locationToIndex: toBucket.locationIndex,
          variantIndex: fromBucket.variantIndex,
          lotIndex: fromBucket.lotIndex ?? -1,
          bucketIndex: fromIdx,
          quantity: qty,
          refTypeCode: 2, // transfer
          refKind: MOVEMENT_REF_KIND.synthetic,
          refIndex: syntheticRefSeq,
          performedOffsetSec: xferOffset,
          receivedOffsetSec: baseReceivedOffset,
          ownerIndex: t % owners.length,
        })
        syntheticRefSeq += 1
      }
    }

    // 6h. Adjust (4%) — signed ±, received_at = performed_at
    const adjustStride = coprimeStride(healthyStorageBuckets.length, 13)
    for (let a = 0; a < targetAdjustCount; a += 1) {
      const bIdx = healthyStorageBuckets[(a * adjustStride + 5) % healthyStorageBuckets.length]
      const bucket = buckets[bIdx]
      const negative = a % 3 === 0 && bucket.onHand > minRetainedHealthy + 5
      const delta = negative ? -rng.int(1, 3) : rng.int(1, 5)
      const adjOffset = pickMovementTimeOffset(-historySec, -1_200)
      bucket.onHand += delta
      pushMovement(movements, {
        typeCode: 6, // adjust
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: delta,
        refTypeCode: 3, // manual
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: adjOffset,
        receivedOffsetSec: adjOffset, // matches wms.inventory.adjust
        ownerIndex: a % owners.length,
      })
      syntheticRefSeq += 1
    }

    // 6i. Cycle count (4%) — signed ±, received_at = originating receipt time <= performed_at
    const ccStride = coprimeStride(healthyStorageBuckets.length, 17)
    for (let cc = 0; cc < targetCycleCountCount; cc += 1) {
      const bIdx = healthyStorageBuckets[(cc * ccStride + 2) % healthyStorageBuckets.length]
      const bucket = buckets[bIdx]
      const negative = cc % 3 === 0 && bucket.onHand > minRetainedHealthy + 5
      const delta = negative ? -rng.int(1, 3) : rng.int(1, 4)
      const baseReceivedOffset = bucket.firstReceiptSec - anchorStartSec
      const ccOffset = pickMovementTimeOffset(Math.max(baseReceivedOffset + 600, -historySec), -1_200)
      bucket.onHand += delta
      pushMovement(movements, {
        typeCode: 7, // cycle_count
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: delta,
        refTypeCode: 3, // manual
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: ccOffset,
        receivedOffsetSec: baseReceivedOffset, // matches wms.inventory.cycleCount
        ownerIndex: cc % owners.length,
      })
      syntheticRefSeq += 1
    }

    // 6j. Return receive (4%) — positive into RET storage (or healthy storage fallback), reference_type = 'rma', received_at = performed_at
    const returnPool = retStorageBuckets.length > 0 ? retStorageBuckets : healthyStorageBuckets
    const returnStride = coprimeStride(returnPool.length, 5)
    for (let r = 0; r < targetReturnReceiveCount; r += 1) {
      const bIdx = returnPool[(r * returnStride + 1) % returnPool.length]
      const bucket = buckets[bIdx]
      const qty = rng.int(1, 6)
      const rmaOffset = pickMovementTimeOffset(-historySec, -1_200)
      bucket.onHand += qty
      pushMovement(movements, {
        typeCode: 8, // return_receive
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 5, // rma
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: rmaOffset,
        receivedOffsetSec: rmaOffset,
        ownerIndex: r % owners.length,
      })
      syntheticRefSeq += 1
    }

    // Top up any small rounding/skipped shortfall so movement count lands exactly on targetMovements
    let topUpCursor = 0
    while (movements.length < targetMovements) {
      const bIdx = healthyStorageBuckets[topUpCursor % healthyStorageBuckets.length]
      topUpCursor += 1
      const bucket = buckets[bIdx]
      const qty = rng.int(5, 20)
      const receivedOffset = pickMovementTimeOffset(-historySec, -1_200)
      bucket.onHand += qty
      if (receivedOffset + anchorStartSec < bucket.firstReceiptSec) {
        bucket.firstReceiptSec = receivedOffset + anchorStartSec
      }
      pushMovement(movements, {
        typeCode: 0, // receipt
        warehouseIndex: bucket.warehouseIndex,
        locationFromIndex: -1,
        locationToIndex: bucket.locationIndex,
        variantIndex: bucket.variantIndex,
        lotIndex: bucket.lotIndex ?? -1,
        bucketIndex: bIdx,
        quantity: qty,
        refTypeCode: 0, // po
        refKind: MOVEMENT_REF_KIND.synthetic,
        refIndex: syntheticRefSeq,
        performedOffsetSec: receivedOffset,
        receivedOffsetSec: receivedOffset,
        ownerIndex: topUpCursor % owners.length,
      })
      syntheticRefSeq += 1
    }
  }

  // 8. Reservations (300 / 3,000 / 15,000 / 60,000)
  // Index eligible reservable buckets by warehouse (only reservable locations, eligible available non-past-due lots, healthy or serial stock)
  const reservableBucketsByWarehouse = new Map<number, number[]>()
  for (const b of buckets) {
    const loc = locations[b.locationIndex]
    if (!loc.isReservable) continue
    const variant = variants[b.variantIndex]
    // Keep low-stock buckets unreserved so their exact low-stock KPI ratios never drift
    if (variant.lowStockTier !== 'none') continue
    if (b.lotIndex !== null) {
      const lot = lots[b.lotIndex]
      if (!isLotReservableAtAnchor(lot, anchorStartMs)) continue
    }
    const free = b.onHand - b.reserved - b.allocated
    if (free <= 1 && variant.trackingMode !== 'serial') continue
    if (free <= 0) continue
    const list = reservableBucketsByWarehouse.get(b.warehouseIndex)
    if (list) list.push(b.index)
    else reservableBucketsByWarehouse.set(b.warehouseIndex, [b.index])
  }

  const minLeaveForBucket = (variant: PlannedVariant): number =>
    variant.trackingMode === 'serial' ? 0 : 12

  const whCursor = new Map<number, number>()
  const pickEligibleBucketForWarehouse = (whIdx: number): number | null => {
    const list = reservableBucketsByWarehouse.get(whIdx)
    if (!list || list.length === 0) return null
    const start = whCursor.get(whIdx) ?? 0
    for (let step = 0; step < list.length; step += 1) {
      const pos = (start + step) % list.length
      const bIdx = list[pos]
      const b = buckets[bIdx]
      const variant = variants[b.variantIndex]
      const free = b.onHand - b.reserved - b.allocated
      // Leave >= 12 on every healthy non-serial bucket (including expiringSoon) so available stays > reorderPoint=10
      const minLeave = minLeaveForBucket(variant)
      if (free - minLeave >= 1) {
        whCursor.set(whIdx, (pos + 1) % list.length)
        return bIdx
      }
    }
    return null
  }

  const reservations: PlannedReservation[] = []
  let activeResCounter = 0
  let activeOrderCursor = 0
  let terminalOrderCursor = 0

  for (let resIndex = 0; resIndex < targets.reservations; resIndex += 1) {
    const { status, allocationState } = resolveReservationStatusAndState(resIndex)
    const sourceType = resolveReservationSourceType(resIndex)

    let whIdx: number
    let sourceId: string

    if (sourceType === 'order' && assignments.length > 0) {
      const pool =
        status === 'active'
          ? activeOrderAssignmentIndices.length > 0
            ? activeOrderAssignmentIndices
            : terminalOrderAssignmentIndices
          : terminalOrderAssignmentIndices.length > 0
            ? terminalOrderAssignmentIndices
            : activeOrderAssignmentIndices
      const assignIdx =
        status === 'active'
          ? pool[activeOrderCursor++ % pool.length]
          : pool[terminalOrderCursor++ % pool.length]
      const assignment = assignments[assignIdx]
      whIdx = assignment.warehouseIndex
      sourceId = assignment.salesOrderId
    } else {
      whIdx = pickActiveWarehouse(rng, activeWarehouseIndices, hotWarehouseIndices)
      sourceId = seedRecordId(namespace, 'res-source', sourceType, resIndex)
    }

    // Active reservation requires an eligible bucket in whIdx; if none available in whIdx and non-order, try another active wh
    let allocatedBucketIdx: number | null = null
    if (status === 'active') {
      allocatedBucketIdx = pickEligibleBucketForWarehouse(whIdx)
      if (allocatedBucketIdx === null && sourceType !== 'order') {
        for (const altWh of activeWarehouseIndices) {
          allocatedBucketIdx = pickEligibleBucketForWarehouse(altWh)
          if (allocatedBucketIdx !== null) {
            whIdx = altWh
            break
          }
        }
      }
    }

    let finalStatus: InventoryReservationStatus = status
    let variantIndex: number
    let lotIndex: number | null = null
    let serialNumber: string | null = null
    let qty = 1

    if (finalStatus === 'active' && allocatedBucketIdx !== null) {
      const bucket = buckets[allocatedBucketIdx]
      const variant = variants[bucket.variantIndex]
      const free = bucket.onHand - bucket.reserved - bucket.allocated
      const minLeave = minLeaveForBucket(variant)
      const maxReserve = Math.max(1, Math.min(variant.trackingMode === 'serial' ? 1 : 5, free - minLeave))
      qty = variant.trackingMode === 'serial' ? 1 : rng.int(1, maxReserve)
      if (allocationState === 'allocated') bucket.allocated += qty
      else bucket.reserved += qty
      variantIndex = bucket.variantIndex
      lotIndex = bucket.lotIndex
      serialNumber = bucket.serialNumber
    } else {
      // Terminal reservation (or fallback if warehouse has no free stock)
      if (finalStatus === 'active') {
        finalStatus = 'fulfilled'
        allocatedBucketIdx = null
      }
      const whBuckets = reservableBucketsByWarehouse.get(whIdx)
      if (whBuckets && whBuckets.length > 0) {
        const sample = buckets[whBuckets[resIndex % whBuckets.length]]
        variantIndex = sample.variantIndex
        lotIndex = sample.lotIndex
        serialNumber = sample.serialNumber
        qty = variants[variantIndex].trackingMode === 'serial' ? 1 : rng.int(1, 5)
      } else {
        variantIndex = resIndex % variants.length
        const v = variants[variantIndex]
        lotIndex = v.lotCount > 0 ? v.lotStartIndex : null
        serialNumber = v.trackingMode === 'serial' ? nextSerial(variantIndex) : null
        qty = v.trackingMode === 'serial' ? 1 : rng.int(1, 5)
      }
    }

    const isAging = finalStatus === 'active' && activeResCounter % 20 < 3 // 15% of active reservations > 7d old
    if (finalStatus === 'active') activeResCounter += 1

    const ageDays = isAging
      ? rng.int(AGING_RESERVATION_DAYS + 1, 30)
      : finalStatus === 'active'
        ? rng.int(0, AGING_RESERVATION_DAYS - 1)
        : rng.int(1, 90)
    const createdAt = new Date(anchorStartMs - ageDays * DAY_MS + rng.int(0, 43_200) * 1_000)

    const expiresAt =
      sourceType === 'checkout'
        ? finalStatus === 'active'
          ? new Date(anchorStartMs + rng.int(15, 60) * 60_000)
          : new Date(createdAt.getTime() + 30 * 60_000)
        : null

    reservations.push({
      index: resIndex,
      id: seedRecordId(namespace, 'reservation', resIndex),
      warehouseIndex: whIdx,
      variantIndex,
      lotIndex,
      serialNumber,
      quantity: qty,
      sourceType,
      sourceId,
      expiresAt,
      status: finalStatus,
      allocationState,
      allocatedBucketIndex: allocatedBucketIdx,
      idempotencyKey: `wms-perf:${input.seed}:res:${resIndex}`,
      createdAt,
      isAging,
    })
  }

  sizeLocationCapacities(locations, buckets, putawayTasks)

  const counts: WmsManifestCounts = {
    wms_warehouses: warehouses.length,
    wms_warehouse_zones: zones.length,
    wms_warehouse_locations: locations.length,
    wms_product_inventory_profiles: profiles.length,
    wms_inventory_lots: lots.length,
    wms_asns: asns.length,
    wms_receiving_lines: receivingLines.length,
    wms_putaway_tasks: putawayTasks.length,
    wms_inventory_movements: movements.length,
    wms_inventory_balances: buckets.length,
    wms_inventory_reservations: reservations.length,
    wms_sales_order_warehouse_assignments: assignments.length,
  }

  return {
    namespace,
    profile: input.profile,
    tier: input.tier,
    seed: input.seed,
    anchor: input.anchor,
    anchorStartSec,
    scale: input.scale,
    scope: input.scope,
    owners,
    referenceMode: input.referenceMode,
    hasExistingPrimaryWarehouse,
    targets,
    warehouses,
    activeWarehouseIndices,
    hotWarehouseIndices,
    zones,
    locations,
    variants,
    profiles,
    lots,
    asns,
    receivingLines,
    putawayTasks,
    buckets,
    movements,
    reservations,
    assignments,
    counts,
  }
}

// --- Materializers (streamed in bounded batches so RAM stays flat) ---

export function buildWarehouseRows(plan: WmsDatasetPlan, start = 0, end = plan.warehouses.length): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.warehouses.length); i += 1) {
    const wh = plan.warehouses[i]
    rows.push({
      id: wh.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      name: wh.name,
      code: wh.code,
      is_active: wh.isActive,
      is_primary: wh.isPrimary,
      address_line1: wh.addressLine1,
      city: wh.city,
      postal_code: wh.postalCode,
      country: wh.country,
      timezone: wh.timezone,
      metadata: JSON.stringify({ seed: 'wms.perf', hot: wh.isHot }),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildZoneRows(plan: WmsDatasetPlan, start = 0, end = plan.zones.length): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.zones.length); i += 1) {
    const zone = plan.zones[i]
    rows.push({
      id: zone.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: plan.warehouses[zone.warehouseIndex].id,
      code: zone.code,
      name: zone.name,
      priority: zone.priority,
      metadata: JSON.stringify({ seed: 'wms.perf' }),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildLocationRows(plan: WmsDatasetPlan, start = 0, end = plan.locations.length): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.locations.length); i += 1) {
    const loc = plan.locations[i]
    rows.push({
      id: loc.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: plan.warehouses[loc.warehouseIndex].id,
      code: loc.code,
      type: loc.type,
      parent_id: loc.parentIndex !== null ? plan.locations[loc.parentIndex].id : null,
      is_active: loc.isActive,
      capacity_units: loc.capacityUnits,
      capacity_weight: loc.capacityWeight,
      constraints: loc.constraints ? JSON.stringify(loc.constraints) : null,
      metadata: JSON.stringify({ seed: 'wms.perf', reservable: loc.isReservable }),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildProfileRows(plan: WmsDatasetPlan, start = 0, end = plan.profiles.length): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.profiles.length); i += 1) {
    const prof = plan.profiles[i]
    rows.push({
      id: prof.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      catalog_product_id: prof.catalogProductId,
      catalog_variant_id: prof.catalogVariantId,
      default_uom: prof.defaultUom,
      track_lot: prof.trackLot,
      track_serial: prof.trackSerial,
      track_expiration: prof.trackExpiration,
      default_strategy: prof.defaultStrategy,
      reorder_point: prof.reorderPoint,
      safety_stock: prof.safetyStock,
      metadata: JSON.stringify({ seed: 'wms.perf' }),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildLotRows(plan: WmsDatasetPlan, start = 0, end = plan.lots.length): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.lots.length); i += 1) {
    const lot = plan.lots[i]
    rows.push({
      id: lot.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      catalog_variant_id: lot.catalogVariantId,
      sku: lot.sku,
      lot_number: lot.lotNumber,
      batch_number: lot.batchNumber,
      manufactured_at: lot.manufacturedAt,
      best_before_at: lot.bestBeforeAt,
      expires_at: lot.expiresAt,
      status: lot.status,
      metadata: JSON.stringify({ seed: 'wms.perf', expiryCategory: lot.expiryCategory }),
      created_at: lot.manufacturedAt ?? now,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildAsnRows(plan: WmsDatasetPlan, start = 0, end = plan.asns.length): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.asns.length); i += 1) {
    const asn = plan.asns[i]
    rows.push({
      id: asn.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: plan.warehouses[asn.warehouseIndex].id,
      vendor_id: asn.vendorId,
      status: asn.status,
      expected_at: asn.expectedAt,
      reference_number: asn.referenceNumber,
      source_key: asn.sourceKey,
      notes: asn.notes,
      metadata: JSON.stringify({ seed: 'wms.perf' }),
      created_at: asn.expectedAt < now ? asn.expectedAt : now,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildReceivingLineRows(
  plan: WmsDatasetPlan,
  start = 0,
  end = plan.receivingLines.length,
): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.receivingLines.length); i += 1) {
    const line = plan.receivingLines[i]
    rows.push({
      id: line.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      asn_id: plan.asns[line.asnIndex].id,
      catalog_variant_id: plan.variants[line.variantIndex].variantId,
      expected_qty: formatNumeric4(line.expectedQty),
      received_qty: formatNumeric4(line.receivedQty),
      lot_number: line.lotNumber,
      serial_numbers: line.serialNumbers ? JSON.stringify(line.serialNumbers) : null,
      qc_status: line.qcStatus,
      target_staging_location_id:
        line.targetStagingLocationIndex !== null ? plan.locations[line.targetStagingLocationIndex].id : null,
      rejection_reason: line.rejectionReason,
      applied_receive_idempotency_keys: line.appliedReceiveIdempotencyKeys
        ? JSON.stringify(line.appliedReceiveIdempotencyKeys)
        : null,
      metadata: JSON.stringify({ seed: 'wms.perf' }),
      created_at: new Date(line.receivedAtSec * 1_000),
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildPutawayTaskRows(
  plan: WmsDatasetPlan,
  start = 0,
  end = plan.putawayTasks.length,
): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.putawayTasks.length); i += 1) {
    const task = plan.putawayTasks[i]
    rows.push({
      id: task.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: plan.warehouses[task.warehouseIndex].id,
      source_location_id: plan.locations[task.sourceLocationIndex].id,
      target_location_id: task.targetLocationIndex !== null ? plan.locations[task.targetLocationIndex].id : null,
      catalog_variant_id: plan.variants[task.variantIndex].variantId,
      lot_id: task.lotIndex !== null ? plan.lots[task.lotIndex].id : null,
      serial_number: task.serialNumber,
      quantity: formatNumeric4(task.quantity),
      status: task.status,
      assigned_to: task.assignedToOwnerIndex !== null ? plan.owners[task.assignedToOwnerIndex] : null,
      priority: task.priority,
      putaway_key: task.putawayKey,
      metadata: JSON.stringify({
        seed: 'wms.perf',
        source: 'asn_receive',
        asnId: plan.asns[task.asnIndex].id,
        receivingLineId: plan.receivingLines[task.receivingLineIndex].id,
        ...(task.putawayKey ? { putawayKey: task.putawayKey } : {}),
      }),
      created_at: new Date(task.receivedAtSec * 1_000),
      updated_at: task.status === 'done' ? new Date(task.performedAtSec * 1_000) : now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildMovementRows(
  plan: WmsDatasetPlan,
  start = 0,
  end = plan.movements.length,
): SqlRow[] {
  const rows: SqlRow[] = []
  const store = plan.movements
  const limit = Math.min(end, store.length)
  for (let i = start; i < limit; i += 1) {
    const type = MOVEMENT_TYPE_BY_CODE[store.typeCode[i]]
    const refType = MOVEMENT_REF_TYPE_BY_CODE[store.refTypeCode[i]]
    const wh = plan.warehouses[store.warehouseIndex[i]]
    const fromIdx = store.locationFromIndex[i]
    const toIdx = store.locationToIndex[i]
    const variant = plan.variants[store.variantIndex[i]]
    const lotIdx = store.lotIndex[i]
    const bucketIdx = store.bucketIndex[i]
    const serialNumber = bucketIdx >= 0 ? plan.buckets[bucketIdx].serialNumber : null
    const performedAt = new Date((plan.anchorStartSec + store.performedOffsetSec[i]) * 1_000)
    const receivedAt = new Date((plan.anchorStartSec + store.receivedOffsetSec[i]) * 1_000)
    const refKind = store.refKind[i]
    const refIndex = store.refIndex[i]

    let referenceId: string
    const metadata: Record<string, unknown> = { seed: 'wms.perf' }
    if (refKind === MOVEMENT_REF_KIND.receivingLine) {
      const line = plan.receivingLines[refIndex]
      const asn = plan.asns[line.asnIndex]
      referenceId = line.id
      metadata.source = 'asn_receive'
      metadata.asnId = asn.id
      metadata.asnReferenceNumber = asn.referenceNumber
    } else if (refKind === MOVEMENT_REF_KIND.putawayTask) {
      const task = plan.putawayTasks[refIndex]
      referenceId = task.id
      metadata.source = 'putaway_complete'
      metadata.putawayTaskId = task.id
    } else if (refKind === MOVEMENT_REF_KIND.salesOrderAssignment) {
      const assignment = plan.assignments[refIndex]
      referenceId = assignment ? assignment.salesOrderId : seedRecordId(plan.namespace, 'mov-ref', refKind, refIndex)
    } else {
      referenceId = seedRecordId(plan.namespace, 'mov-ref', refType, refIndex)
    }

    rows.push({
      id: seedRecordId(plan.namespace, 'movement', i),
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: wh.id,
      location_from_id: fromIdx >= 0 ? plan.locations[fromIdx].id : null,
      location_to_id: toIdx >= 0 ? plan.locations[toIdx].id : null,
      catalog_variant_id: variant.variantId,
      lot_id: lotIdx >= 0 ? plan.lots[lotIdx].id : null,
      serial_number: serialNumber,
      quantity: formatNumeric4(store.quantity[i]),
      type,
      reference_type: refType,
      reference_id: referenceId,
      performed_by: plan.owners[store.ownerIndex[i] % plan.owners.length],
      performed_at: performedAt,
      received_at: receivedAt,
      reason: type === 'adjust' ? 'Inventory adjustment' : type === 'cycle_count' ? 'Cycle count reconciliation' : null,
      reason_code: type === 'adjust' ? 'PERF_ADJ' : type === 'cycle_count' ? 'PERF_CC' : null,
      idempotency_key: `wms-perf:${plan.seed}:mov:${i}`,
      metadata: JSON.stringify(metadata),
      created_at: performedAt,
      updated_at: performedAt,
      deleted_at: null,
    })
  }
  return rows
}

/**
 * NOTE: `quantity_available` is intentionally OMITTED because it is a PostgreSQL
 * `GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved - quantity_allocated) STORED` column.
 */
export function buildBalanceRows(
  plan: WmsDatasetPlan,
  start = 0,
  end = plan.buckets.length,
): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.buckets.length); i += 1) {
    const bucket = plan.buckets[i]
    rows.push({
      id: bucket.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: plan.warehouses[bucket.warehouseIndex].id,
      location_id: plan.locations[bucket.locationIndex].id,
      catalog_variant_id: plan.variants[bucket.variantIndex].variantId,
      lot_id: bucket.lotIndex !== null ? plan.lots[bucket.lotIndex].id : null,
      serial_number: bucket.serialNumber,
      quantity_on_hand: formatNumeric4(bucket.onHand),
      quantity_reserved: formatNumeric4(bucket.reserved),
      quantity_allocated: formatNumeric4(bucket.allocated),
      metadata: JSON.stringify({ seed: 'wms.perf' }),
      created_at: new Date(bucket.firstReceiptSec * 1_000),
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildReservationRows(
  plan: WmsDatasetPlan,
  start = 0,
  end = plan.reservations.length,
): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.reservations.length); i += 1) {
    const res = plan.reservations[i]
    const metadata: Record<string, unknown> = {
      seed: 'wms.perf',
      allocationState: res.allocationState,
    }
    if (res.status === 'active' && res.allocatedBucketIndex !== null) {
      const bucket = plan.buckets[res.allocatedBucketIndex]
      metadata.allocatedBuckets = [
        {
          balanceId: bucket.id,
          locationId: plan.locations[bucket.locationIndex].id,
          lotId: bucket.lotIndex !== null ? plan.lots[bucket.lotIndex].id : null,
          serialNumber: bucket.serialNumber,
          quantity: res.quantity,
        },
      ]
    }
    rows.push({
      id: res.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      warehouse_id: plan.warehouses[res.warehouseIndex].id,
      catalog_variant_id: plan.variants[res.variantIndex].variantId,
      lot_id: res.lotIndex !== null ? plan.lots[res.lotIndex].id : null,
      serial_number: res.serialNumber,
      quantity: formatNumeric4(res.quantity),
      source_type: res.sourceType,
      source_id: res.sourceId,
      expires_at: res.expiresAt,
      status: res.status,
      idempotency_key: res.idempotencyKey,
      metadata: JSON.stringify(metadata),
      created_at: res.createdAt,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}

export function buildAssignmentRows(
  plan: WmsDatasetPlan,
  start = 0,
  end = plan.assignments.length,
): SqlRow[] {
  const rows: SqlRow[] = []
  const now = plan.anchor
  for (let i = start; i < Math.min(end, plan.assignments.length); i += 1) {
    const assignment = plan.assignments[i]
    rows.push({
      id: assignment.id,
      organization_id: plan.scope.organizationId,
      tenant_id: plan.scope.tenantId,
      sales_order_id: assignment.salesOrderId,
      warehouse_id: plan.warehouses[assignment.warehouseIndex].id,
      assigned_by: plan.owners[assignment.assignedByOwnerIndex % plan.owners.length],
      notes: assignment.notes,
      metadata: JSON.stringify({ seed: 'wms.perf' }),
      created_at: assignment.createdAt,
      updated_at: now,
      deleted_at: null,
    })
  }
  return rows
}
