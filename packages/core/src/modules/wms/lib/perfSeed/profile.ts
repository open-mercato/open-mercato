import { REFERENCE_UNIT_CODES } from '@open-mercato/shared/lib/units/unitCodes'
import type { PerfTier } from './types'
import type { WmsPerfProfileId } from './options'

export type WmsTierTarget = {
  warehouses: number
  zonesPerWarehouse: number
  locationsPerWarehouse: number
  products: number
  variantsPerProduct: number
  lotsPerTrackedVariant: number
  asns: number
  receivingLines: number
  putawayTasks: number
  movements: number
  balances: number
  reservations: number
  salesOrderAssignments: number
}

export type WmsPerfProfile = {
  id: WmsPerfProfileId
  historyDays: number
  recentWindowDays: number
  catalogArrayCap: number
  tiers: Record<PerfTier, WmsTierTarget>
}

export const WMS_UOM_CODES = [...REFERENCE_UNIT_CODES, 'box', 'pallet'] as const
export type WmsUomCode = (typeof WMS_UOM_CODES)[number]

export const WMS_UOM_ENTRIES: ReadonlyArray<{ value: WmsUomCode; label: string }> = [
  { value: 'pc', label: 'Piece (pc)' },
  { value: 'kg', label: 'Kilogram (kg)' },
  { value: 'l', label: 'Liter (l)' },
  { value: 'm', label: 'Meter (m)' },
  { value: 'm2', label: 'Square meter (m2)' },
  { value: 'm3', label: 'Cubic meter (m3)' },
  { value: 'box', label: 'Box (box)' },
  { value: 'pallet', label: 'Pallet (pallet)' },
]

export const ZONE_TEMPLATES = [
  { code: 'RCV', name: 'Receiving Zone', priority: 10 },
  { code: 'PICK', name: 'Fast Pick Zone', priority: 20 },
  { code: 'BULK', name: 'Bulk Reserve Zone', priority: 30 },
  { code: 'COLD', name: 'Cold Chain Zone', priority: 40 },
  { code: 'SER', name: 'Serialized High-Value Zone', priority: 45 },
  { code: 'RET', name: 'Returns Inspection Zone', priority: 50 },
] as const

export const WAREHOUSE_CITIES = [
  { city: 'Warsaw', country: 'PL', postalPrefix: '00-', timezone: 'Europe/Warsaw', street: 'Logistyczna' },
  { city: 'Berlin', country: 'DE', postalPrefix: '10', timezone: 'Europe/Berlin', street: 'Industriestrasse' },
  { city: 'Amsterdam', country: 'NL', postalPrefix: '10', timezone: 'Europe/Amsterdam', street: 'Havenweg' },
  { city: 'Prague', country: 'CZ', postalPrefix: '11', timezone: 'Europe/Prague', street: 'Skladova' },
  { city: 'Vienna', country: 'AT', postalPrefix: '10', timezone: 'Europe/Vienna', street: 'Frachtgasse' },
  { city: 'Lyon', country: 'FR', postalPrefix: '69', timezone: 'Europe/Paris', street: 'Rue des Entrepots' },
  { city: 'Milan', country: 'IT', postalPrefix: '20', timezone: 'Europe/Rome', street: 'Via Logistica' },
  { city: 'Madrid', country: 'ES', postalPrefix: '28', timezone: 'Europe/Madrid', street: 'Calle Almacen' },
] as const

export const WAREHOUSE_REGION_LABELS = [
  'North Hub',
  'Central Distribution',
  'West Fulfillment',
  'South Logistics',
  'East Gateway',
  'Metro Express',
  'Port Terminal',
  'Alpine Depot',
] as const

export const QC_REJECTION_REASONS = [
  'Damaged outer packaging during transit',
  'Lot expiration window below receiving threshold',
  'Quantity mismatch against packing slip',
  'Temperature excursion logged in cold chain',
  'Missing barcode or unreadable serial label',
] as const

export const NO_MATCH_TERMS = [
  'zxq-wms-nomatch-918273',
  'qqq-nonexistent-lot-4488',
  'vvv-invalid-asn-776611',
  'kkk-missing-bin-000999',
] as const

export const WMS_PERF_PROFILE_DEFS: Record<WmsPerfProfileId, WmsPerfProfile> = {
  'perf-v1': {
    id: 'perf-v1',
    historyDays: 180,
    recentWindowDays: 7,
    catalogArrayCap: 2000,
    tiers: {
      XS: {
        warehouses: 2,
        zonesPerWarehouse: 3,
        locationsPerWarehouse: 40,
        products: 100,
        variantsPerProduct: 2,
        lotsPerTrackedVariant: 5,
        asns: 50,
        receivingLines: 200,
        putawayTasks: 150,
        movements: 2_400,
        balances: 600,
        reservations: 300,
        salesOrderAssignments: 200,
      },
      S: {
        warehouses: 4,
        zonesPerWarehouse: 4,
        locationsPerWarehouse: 100,
        products: 800,
        variantsPerProduct: 2,
        lotsPerTrackedVariant: 5,
        asns: 400,
        receivingLines: 1_600,
        putawayTasks: 1_200,
        movements: 24_000,
        balances: 6_000,
        reservations: 3_000,
        salesOrderAssignments: 2_000,
      },
      M: {
        warehouses: 8,
        zonesPerWarehouse: 5,
        locationsPerWarehouse: 250,
        products: 4_000,
        variantsPerProduct: 2,
        lotsPerTrackedVariant: 5,
        asns: 2_000,
        receivingLines: 8_000,
        putawayTasks: 6_000,
        movements: 120_000,
        balances: 30_000,
        reservations: 15_000,
        salesOrderAssignments: 10_000,
      },
      L: {
        warehouses: 16,
        zonesPerWarehouse: 6,
        locationsPerWarehouse: 500,
        products: 16_000,
        variantsPerProduct: 2,
        lotsPerTrackedVariant: 5,
        asns: 8_000,
        receivingLines: 32_000,
        putawayTasks: 24_000,
        movements: 480_000,
        balances: 120_000,
        reservations: 60_000,
        salesOrderAssignments: 40_000,
      },
    },
  },
}

export type ResolvedWmsTargets = {
  warehouses: number
  inactiveWarehouses: number
  zonesPerWarehouse: number
  locationsPerWarehouse: number
  dockPerWarehouse: number
  stagingPerWarehouse: number
  products: number
  variantsPerProduct: number
  lotsPerTrackedVariant: number
  asns: number
  receivingLines: number
  putawayTasks: number
  movements: number
  balances: number
  reservations: number
  salesOrderAssignments: number
}

function scaleCount(base: number, scale: number, min: number): number {
  if (scale === 1) return base
  return Math.max(min, Math.round(base * scale))
}

export function resolveWmsTargets(
  profile: WmsPerfProfile,
  tier: PerfTier,
  scale: number,
): ResolvedWmsTargets {
  const base = profile.tiers[tier]
  const warehouses = scaleCount(base.warehouses, scale, 1)
  const inactiveWarehouses = tier !== 'XS' && warehouses >= 2 ? 1 : 0
  const zonesPerWarehouse = scale >= 1
    ? base.zonesPerWarehouse
    : Math.max(2, Math.min(base.zonesPerWarehouse, Math.round(base.zonesPerWarehouse * Math.max(scale, 0.5))))

  const dockPerWarehouse = scale >= 1 ? 2 : 1
  const stagingPerWarehouse = scale >= 1 ? 2 : 1
  // Ensure at least dock + staging + zone + aisle + rack + 4 reservable leaf storage bins
  const minLocations = dockPerWarehouse + stagingPerWarehouse + 7
  const locationsPerWarehouse = scaleCount(base.locationsPerWarehouse, scale, minLocations)

  const products = scaleCount(base.products, scale, 10)
  const asns = scaleCount(base.asns, scale, 4)
  const receivingLines = scaleCount(base.receivingLines, scale, Math.max(asns * 2, 12))
  const putawayTasks = scaleCount(base.putawayTasks, scale, 8)
  const balances = scaleCount(base.balances, scale, 24)
  const movements = scaleCount(base.movements, scale, Math.max(balances * 3, 120))
  const reservations = scaleCount(base.reservations, scale, 16)
  const salesOrderAssignments = scaleCount(base.salesOrderAssignments, scale, 10)

  return {
    warehouses,
    inactiveWarehouses,
    zonesPerWarehouse,
    locationsPerWarehouse,
    dockPerWarehouse,
    stagingPerWarehouse,
    products,
    variantsPerProduct: base.variantsPerProduct,
    lotsPerTrackedVariant: base.lotsPerTrackedVariant,
    asns,
    receivingLines,
    putawayTasks,
    movements,
    balances,
    reservations,
    salesOrderAssignments,
  }
}
