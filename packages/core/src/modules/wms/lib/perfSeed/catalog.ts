import {
  buildManifestBase,
  createRng,
  formatAnchorDate,
  summarizeLinkedPools,
  type LinkedReferencePool,
  type Rng,
} from '@open-mercato/shared/lib/perfSeed'
import type { WmsDatasetPlan } from './generator'
import { NO_MATCH_TERMS, WAREHOUSE_CITIES } from './profile'
import { WMS_SEED_SUITE, type WmsManifestCounts, type WmsPerfManifest, type WmsReferenceMode } from './types'

export type WmsUniqueSearchTerm = {
  term: string
  entity: 'warehouse' | 'warehouse_location' | 'inventory_lot' | 'asn'
  recordId: string
}

export type WmsPerfCatalog = {
  version: 1
  suite: typeof WMS_SEED_SUITE
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  referenceMode: WmsReferenceMode
  tenantId: string
  organizationId: string
  warehouses: {
    primaryId: string | null
    hotIds: string[]
    activeIds: string[]
    inactiveIds: string[]
    codes: string[]
  }
  zones: {
    ids: string[]
    codes: string[]
  }
  locations: {
    reservableIds: string[]
    stagingIds: string[]
    dockIds: string[]
    codes: string[]
  }
  variants: {
    hotIds: string[]
    hotSkus: string[]
    trackedIds: string[]
    lowStockIds: string[]
    criticalStockIds: string[]
    skus: string[]
  }
  lots: {
    availableIds: string[]
    expiringSoonIds: string[]
    pastDueAvailableIds: string[]
    expiredIds: string[]
    holdOrQuarantineIds: string[]
    lotNumbers: string[]
  }
  balances: {
    ids: string[]
  }
  reservations: {
    activeReservedIds: string[]
    activeAllocatedIds: string[]
    agingActiveIds: string[]
    checkoutIds: string[]
    fulfilledIds: string[]
    releasedIds: string[]
  }
  salesOrderAssignments: {
    ids: string[]
    salesOrderIds: string[]
  }
  asns: {
    byStatus: Record<string, string[]>
    referenceNumbers: string[]
  }
  putawayTasks: {
    byStatus: Record<string, string[]>
  }
  owners: string[]
  searchTerms: {
    unique: WmsUniqueSearchTerm[]
    prefix: string[]
    common: string[]
    noMatch: string[]
  }
}

const UNIQUE_TERM_LIMIT = 50
const PREFIX_TERM_LIMIT = 15
const COMMON_TERM_LIMIT = 15

function createReservoir<T>(cap: number, rng: Rng): { add: (value: T) => void; values: T[] } {
  const values: T[] = []
  let seen = 0
  return {
    values,
    add(value: T) {
      if (cap <= 0) return
      seen += 1
      if (values.length < cap) {
        values.push(value)
        return
      }
      const slot = rng.int(0, seen - 1)
      if (slot < cap) values[slot] = value
    },
  }
}

export function buildWmsManifest(
  plan: WmsDatasetPlan,
  counts: WmsManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
  linkedPools?: readonly LinkedReferencePool<unknown>[] | null,
): WmsPerfManifest {
  const sanitizedPools = linkedPools?.map((pool) => ({
    ...pool,
    // Omit machine-local absolute catalogPath so manifest.checksum is identical across machines
    catalogPath: undefined,
  }))
  const linkedReferences = sanitizedPools && sanitizedPools.length > 0
    ? summarizeLinkedPools(sanitizedPools)
    : undefined

  return buildManifestBase<WmsManifestCounts>({
    suite: WMS_SEED_SUITE,
    profile: plan.profile.id,
    tier: plan.tier,
    seed: plan.seed,
    anchor: formatAnchorDate(plan.anchor),
    scale: plan.scale,
    scope: plan.scope,
    counts,
    linkedReferences,
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt,
  })
}

export function buildWmsCatalog(plan: WmsDatasetPlan): WmsPerfCatalog {
  const cap = plan.profile.catalogArrayCap
  const rng = createRng(`${plan.namespace}|catalog|${plan.tier}|${plan.scale}`)

  const primaryWarehouse = plan.warehouses.find((w) => w.isPrimary) ?? null
  const hotIds = plan.warehouses.filter((w) => w.isHot).map((w) => w.id).slice(0, cap)
  const activeIds = plan.warehouses.filter((w) => w.isActive).map((w) => w.id).slice(0, cap)
  const inactiveIds = plan.warehouses.filter((w) => !w.isActive).map((w) => w.id).slice(0, cap)
  const warehouseCodes = plan.warehouses.map((w) => w.code).slice(0, cap)

  const zoneIds = createReservoir<string>(cap, rng)
  const zoneCodesSet = new Set<string>()
  for (const z of plan.zones) {
    zoneIds.add(z.id)
    zoneCodesSet.add(z.code)
  }

  const reservableLocIds = createReservoir<string>(cap, rng)
  const stagingLocIds = createReservoir<string>(cap, rng)
  const dockLocIds = createReservoir<string>(cap, rng)
  const locationCodes = createReservoir<string>(cap, rng)
  for (const loc of plan.locations) {
    locationCodes.add(loc.code)
    if (loc.type === 'staging') stagingLocIds.add(loc.id)
    else if (loc.type === 'dock') dockLocIds.add(loc.id)
    else if (loc.type === 'bin' || loc.type === 'slot') reservableLocIds.add(loc.id)
  }

  const hotVariantIds = createReservoir<string>(cap, rng)
  const hotVariantSkus = createReservoir<string>(cap, rng)
  const trackedVariantIds = createReservoir<string>(cap, rng)
  const lowStockVariantIds = createReservoir<string>(cap, rng)
  const criticalStockVariantIds = createReservoir<string>(cap, rng)
  const variantSkus = createReservoir<string>(cap, rng)

  for (const variant of plan.variants) {
    variantSkus.add(variant.sku)
    if (variant.isHot) {
      hotVariantIds.add(variant.variantId)
      hotVariantSkus.add(variant.sku)
    }
    if (variant.trackingMode !== 'standard') {
      trackedVariantIds.add(variant.variantId)
    }
    if (variant.lowStockTier === 'below_reorder' || variant.lowStockTier === 'below_safety') {
      lowStockVariantIds.add(variant.variantId)
    }
    if (variant.lowStockTier === 'below_safety') {
      criticalStockVariantIds.add(variant.variantId)
    }
  }

  // Track which lots have positive available balance for pastDueAvailableIds
  const lotPositiveAvailable = new Set<number>()
  const balanceIds = createReservoir<string>(cap, rng)
  for (const bucket of plan.buckets) {
    balanceIds.add(bucket.id)
    const available = bucket.onHand - bucket.reserved - bucket.allocated
    if (bucket.lotIndex !== null && available > 0) {
      lotPositiveAvailable.add(bucket.lotIndex)
    }
  }

  const availableLotIds = createReservoir<string>(cap, rng)
  const expiringSoonLotIds = createReservoir<string>(cap, rng)
  const pastDueAvailableLotIds = createReservoir<string>(cap, rng)
  const expiredLotIds = createReservoir<string>(cap, rng)
  const holdOrQuarantineLotIds = createReservoir<string>(cap, rng)
  const lotNumbers = createReservoir<string>(cap, rng)

  for (const lot of plan.lots) {
    lotNumbers.add(lot.lotNumber)
    if (lot.status === 'available') {
      availableLotIds.add(lot.id)
      if (lot.expiryCategory === 'expiringSoon' && lotPositiveAvailable.has(lot.index)) {
        expiringSoonLotIds.add(lot.id)
      } else if (lot.expiryCategory === 'pastDue' && lotPositiveAvailable.has(lot.index)) {
        pastDueAvailableLotIds.add(lot.id)
      }
    } else if (lot.status === 'expired') {
      expiredLotIds.add(lot.id)
    } else if (lot.status === 'hold' || lot.status === 'quarantine') {
      holdOrQuarantineLotIds.add(lot.id)
    }
  }

  const activeReservedIds = createReservoir<string>(cap, rng)
  const activeAllocatedIds = createReservoir<string>(cap, rng)
  const agingActiveIds = createReservoir<string>(cap, rng)
  const checkoutIds = createReservoir<string>(cap, rng)
  const fulfilledIds = createReservoir<string>(cap, rng)
  const releasedIds = createReservoir<string>(cap, rng)

  for (const res of plan.reservations) {
    if (res.sourceType === 'checkout') checkoutIds.add(res.id)
    if (res.status === 'active') {
      if (res.allocationState === 'allocated') activeAllocatedIds.add(res.id)
      else activeReservedIds.add(res.id)
      if (res.isAging) agingActiveIds.add(res.id)
    } else if (res.status === 'fulfilled') {
      fulfilledIds.add(res.id)
    } else if (res.status === 'released') {
      releasedIds.add(res.id)
    }
  }

  const assignmentIds = createReservoir<string>(cap, rng)
  const assignedOrderIds = createReservoir<string>(cap, rng)
  for (const assignment of plan.assignments) {
    assignmentIds.add(assignment.id)
    assignedOrderIds.add(assignment.salesOrderId)
  }

  const asnsByStatus: Record<string, ReturnType<typeof createReservoir<string>>> = {
    draft: createReservoir<string>(cap, rng),
    in_transit: createReservoir<string>(cap, rng),
    received: createReservoir<string>(cap, rng),
    closed: createReservoir<string>(cap, rng),
  }
  const asnReferenceNumbers = createReservoir<string>(cap, rng)
  for (const asn of plan.asns) {
    asnsByStatus[asn.status]?.add(asn.id)
    asnReferenceNumbers.add(asn.referenceNumber)
  }

  const putawayByStatus: Record<string, ReturnType<typeof createReservoir<string>>> = {
    open: createReservoir<string>(cap, rng),
    in_progress: createReservoir<string>(cap, rng),
    done: createReservoir<string>(cap, rng),
    cancelled: createReservoir<string>(cap, rng),
  }
  for (const task of plan.putawayTasks) {
    putawayByStatus[task.status]?.add(task.id)
  }

  // Search terms aligned with packages/core/src/modules/wms/search.ts (warehouse, location, asn, lot)
  const uniqueTerms: WmsUniqueSearchTerm[] = []
  for (const wh of plan.warehouses.slice(0, 10)) {
    uniqueTerms.push({ term: wh.code, entity: 'warehouse', recordId: wh.id })
  }
  for (const loc of plan.locations.filter((l) => l.type === 'bin' || l.type === 'slot').slice(0, 12)) {
    uniqueTerms.push({ term: loc.code, entity: 'warehouse_location', recordId: loc.id })
  }
  for (const asn of plan.asns.slice(0, 14)) {
    uniqueTerms.push({ term: asn.referenceNumber, entity: 'asn', recordId: asn.id })
  }
  for (const lot of plan.lots.slice(0, Math.max(0, UNIQUE_TERM_LIMIT - uniqueTerms.length))) {
    uniqueTerms.push({ term: lot.lotNumber, entity: 'inventory_lot', recordId: lot.id })
  }

  const prefixTerms = Array.from(
    new Set([
      'WH-PERF-',
      'ASN-PERF-',
      'LOT-000',
      'BIN-000',
      'SLT-000',
      'STG-',
      'DOCK-',
      ...plan.warehouses.slice(0, 4).map((w) => w.code.slice(0, 10)),
    ]),
  ).slice(0, PREFIX_TERM_LIMIT)

  const commonTerms = Array.from(
    new Set([
      ...plan.warehouses.map((w) => w.city).filter((c): c is string => Boolean(c)),
      ...WAREHOUSE_CITIES.map((c) => c.city),
      'available',
      'closed',
      'received',
      'open',
      'done',
      'fefo',
      'fifo',
    ]),
  ).slice(0, COMMON_TERM_LIMIT)

  return {
    version: 1,
    suite: WMS_SEED_SUITE,
    profile: plan.profile.id,
    tier: plan.tier,
    seed: plan.seed,
    anchor: formatAnchorDate(plan.anchor),
    scale: plan.scale,
    referenceMode: plan.referenceMode,
    tenantId: plan.scope.tenantId,
    organizationId: plan.scope.organizationId,
    warehouses: {
      primaryId: primaryWarehouse?.id ?? null,
      hotIds,
      activeIds,
      inactiveIds,
      codes: warehouseCodes,
    },
    zones: {
      ids: zoneIds.values,
      codes: Array.from(zoneCodesSet),
    },
    locations: {
      reservableIds: reservableLocIds.values,
      stagingIds: stagingLocIds.values,
      dockIds: dockLocIds.values,
      codes: locationCodes.values,
    },
    variants: {
      hotIds: hotVariantIds.values,
      hotSkus: hotVariantSkus.values,
      trackedIds: trackedVariantIds.values,
      lowStockIds: lowStockVariantIds.values,
      criticalStockIds: criticalStockVariantIds.values,
      skus: variantSkus.values,
    },
    lots: {
      availableIds: availableLotIds.values,
      expiringSoonIds: expiringSoonLotIds.values,
      pastDueAvailableIds: pastDueAvailableLotIds.values,
      expiredIds: expiredLotIds.values,
      holdOrQuarantineIds: holdOrQuarantineLotIds.values,
      lotNumbers: lotNumbers.values,
    },
    balances: {
      ids: balanceIds.values,
    },
    reservations: {
      activeReservedIds: activeReservedIds.values,
      activeAllocatedIds: activeAllocatedIds.values,
      agingActiveIds: agingActiveIds.values,
      checkoutIds: checkoutIds.values,
      fulfilledIds: fulfilledIds.values,
      releasedIds: releasedIds.values,
    },
    salesOrderAssignments: {
      ids: assignmentIds.values,
      salesOrderIds: assignedOrderIds.values,
    },
    asns: {
      byStatus: Object.fromEntries(Object.entries(asnsByStatus).map(([k, v]) => [k, v.values])),
      referenceNumbers: asnReferenceNumbers.values,
    },
    putawayTasks: {
      byStatus: Object.fromEntries(Object.entries(putawayByStatus).map(([k, v]) => [k, v.values])),
    },
    owners: [...plan.owners].slice(0, cap),
    searchTerms: {
      unique: uniqueTerms,
      prefix: prefixTerms,
      common: commonTerms,
      noMatch: [...NO_MATCH_TERMS],
    },
  }
}
