import type {
  LinkedReferencePool,
  PerfManifestBase,
  PerfTier,
  SeedIdentityBase,
  SeedScope,
  SeedStateFile,
  SqlRow,
  SqlValue,
} from '@open-mercato/shared/lib/perfSeed'
import type {
  AsnStatus,
  InventoryLotStatus,
  InventoryMovementReferenceType,
  InventoryMovementType,
  InventoryReservationSourceType,
  InventoryReservationStatus,
  InventoryStrategy,
  PutawayTaskStatus,
  ReceivingLineQcStatus,
  WarehouseLocationType,
} from '@open-mercato/core/modules/wms/data/entities'

export type { PerfTier, SeedScope, SqlRow, SqlValue }

export const WMS_SEED_SUITE = 'wms' as const

export const WMS_SEED_TABLES = [
  'wms_warehouses',
  'wms_warehouse_zones',
  'wms_warehouse_locations',
  'wms_product_inventory_profiles',
  'wms_inventory_lots',
  'wms_asns',
  'wms_receiving_lines',
  'wms_putaway_tasks',
  'wms_inventory_movements',
  'wms_inventory_balances',
  'wms_inventory_reservations',
  'wms_sales_order_warehouse_assignments',
] as const

export type WmsSeedTable = (typeof WMS_SEED_TABLES)[number]

export const WMS_ENTITY_ID_BY_TABLE: Record<WmsSeedTable, string> = {
  wms_warehouses: 'wms:warehouse',
  wms_warehouse_zones: 'wms:warehouse_zone',
  wms_warehouse_locations: 'wms:warehouse_location',
  wms_product_inventory_profiles: 'wms:product_inventory_profile',
  wms_inventory_lots: 'wms:inventory_lot',
  wms_asns: 'wms:asn',
  wms_receiving_lines: 'wms:receiving_line',
  wms_putaway_tasks: 'wms:putaway_task',
  wms_inventory_movements: 'wms:inventory_movement',
  wms_inventory_balances: 'wms:inventory_balance',
  wms_inventory_reservations: 'wms:inventory_reservation',
  wms_sales_order_warehouse_assignments: 'wms:sales_order_warehouse_assignment',
}

export const WMS_STATIC_JSONB_COLUMNS: Readonly<Record<WmsSeedTable, ReadonlySet<string>>> = {
  wms_warehouses: new Set(['metadata']),
  wms_warehouse_zones: new Set(['metadata']),
  wms_warehouse_locations: new Set(['metadata', 'constraints']),
  wms_product_inventory_profiles: new Set(['metadata']),
  wms_inventory_lots: new Set(['metadata']),
  wms_asns: new Set(['metadata']),
  wms_receiving_lines: new Set(['metadata', 'serial_numbers', 'applied_receive_idempotency_keys']),
  wms_putaway_tasks: new Set(['metadata']),
  wms_inventory_movements: new Set(['metadata']),
  wms_inventory_balances: new Set(['metadata']),
  wms_inventory_reservations: new Set(['metadata']),
  wms_sales_order_warehouse_assignments: new Set(['metadata']),
}

export const WMS_SEED_PHASES = [
  'topology',
  'profiles',
  'lots',
  'asns',
  'putaway',
  'movements',
  'balances',
  'reservations',
  'assignments',
] as const

export type WmsSeedPhase = (typeof WMS_SEED_PHASES)[number]

export type WmsReferenceMode = 'standalone' | 'linked'

export type WmsManifestCounts = Record<WmsSeedTable, number>

export function emptyWmsManifestCounts(): WmsManifestCounts {
  return {
    wms_warehouses: 0,
    wms_warehouse_zones: 0,
    wms_warehouse_locations: 0,
    wms_product_inventory_profiles: 0,
    wms_inventory_lots: 0,
    wms_asns: 0,
    wms_receiving_lines: 0,
    wms_putaway_tasks: 0,
    wms_inventory_movements: 0,
    wms_inventory_balances: 0,
    wms_inventory_reservations: 0,
    wms_sales_order_warehouse_assignments: 0,
  }
}

export type WmsSeedProgress = Record<WmsSeedPhase, number>

export function emptyWmsSeedProgress(): WmsSeedProgress {
  return {
    topology: 0,
    profiles: 0,
    lots: 0,
    asns: 0,
    putaway: 0,
    movements: 0,
    balances: 0,
    reservations: 0,
    assignments: 0,
  }
}

export type WmsSeedIdentity = SeedIdentityBase & {
  referenceMode: WmsReferenceMode
}

export type WmsSeedState = SeedStateFile<WmsSeedIdentity, WmsSeedProgress, WmsManifestCounts>

export type WmsPerfManifest = PerfManifestBase<WmsManifestCounts>

export type LinkedVariantRef = {
  productId: string
  variantId: string
  sku: string
}

export type LinkedOrderRef = {
  orderId: string
  status: string | null
}

export type WmsCatalogInputFlags = {
  catalog: boolean
  sales: boolean
  customers: boolean
}

export type WmsLinkedPools = {
  variants: LinkedVariantRef[]
  orders: LinkedOrderRef[]
  vendors: string[]
  pools: LinkedReferencePool<unknown>[]
  catalogInputs: WmsCatalogInputFlags
}

export type TrackingMode = 'standard' | 'lot_expiry' | 'lot_only' | 'serial'

export type LowStockTier = 'none' | 'below_reorder' | 'below_safety'

export type PlannedWarehouse = {
  index: number
  id: string
  code: string
  name: string
  isPrimary: boolean
  isActive: boolean
  isHot: boolean
  addressLine1: string | null
  city: string | null
  postalCode: string | null
  country: string | null
  timezone: string
  dockLocationIndices: number[]
  stagingLocationIndices: number[]
  storageLocationIndices: number[]
  retStorageLocationIndices: number[]
}

export type PlannedZone = {
  index: number
  id: string
  warehouseIndex: number
  code: string
  name: string
  priority: number
}

export type PlannedLocation = {
  index: number
  id: string
  warehouseIndex: number
  code: string
  type: WarehouseLocationType
  parentIndex: number | null
  isActive: boolean
  isReservable: boolean
  isRetZone: boolean
  capacityUnits: string | null
  capacityWeight: string | null
  constraints: Record<string, unknown> | null
}

export type PlannedVariant = {
  index: number
  productIndex: number
  productId: string
  variantId: string
  sku: string
  trackingMode: TrackingMode
  strategy: InventoryStrategy
  defaultUom: string
  hasVariantOverride: boolean
  lowStockTier: LowStockTier
  reorderPoint: number
  safetyStock: number
  isHot: boolean
  lotStartIndex: number
  lotCount: number
}

export type PlannedProfile = {
  index: number
  id: string
  catalogProductId: string
  catalogVariantId: string | null
  defaultUom: string
  trackLot: boolean
  trackSerial: boolean
  trackExpiration: boolean
  defaultStrategy: InventoryStrategy
  reorderPoint: string
  safetyStock: string
}

export type LotExpiryCategory = 'normal' | 'expiringSoon' | 'pastDue' | 'expired' | 'none'

export type PlannedLot = {
  index: number
  id: string
  variantIndex: number
  catalogVariantId: string
  sku: string
  lotNumber: string
  batchNumber: string
  status: InventoryLotStatus
  expiryCategory: LotExpiryCategory
  manufacturedAt: Date | null
  bestBeforeAt: Date | null
  expiresAt: Date | null
}

export type PlannedAsn = {
  index: number
  id: string
  warehouseIndex: number
  vendorId: string | null
  status: AsnStatus
  expectedAt: Date
  referenceNumber: string
  sourceKey: string | null
  notes: string | null
}

export type PlannedReceivingLine = {
  index: number
  id: string
  asnIndex: number
  warehouseIndex: number
  variantIndex: number
  expectedQty: number
  receivedQty: number
  lotIndex: number | null
  lotNumber: string | null
  serialNumbers: string[] | null
  qcStatus: ReceivingLineQcStatus
  targetStagingLocationIndex: number | null
  rejectionReason: string | null
  appliedReceiveIdempotencyKeys: string[] | null
  receivedAtSec: number
}

export type PlannedPutawayTask = {
  index: number
  id: string
  warehouseIndex: number
  sourceLocationIndex: number
  targetLocationIndex: number | null
  variantIndex: number
  lotIndex: number | null
  serialNumber: string | null
  quantity: number
  status: PutawayTaskStatus
  assignedToOwnerIndex: number | null
  priority: number
  putawayKey: string | null
  receivingLineIndex: number
  asnIndex: number
  performedAtSec: number
  receivedAtSec: number
}

export type PlannedBalanceBucket = {
  index: number
  id: string
  warehouseIndex: number
  locationIndex: number
  variantIndex: number
  lotIndex: number | null
  serialNumber: string | null
  onHand: number
  reserved: number
  allocated: number
  firstReceiptSec: number
}

export type PlannedReservation = {
  index: number
  id: string
  warehouseIndex: number
  variantIndex: number
  lotIndex: number | null
  serialNumber: string | null
  quantity: number
  sourceType: InventoryReservationSourceType
  sourceId: string
  expiresAt: Date | null
  status: InventoryReservationStatus
  allocationState: 'reserved' | 'allocated'
  allocatedBucketIndex: number | null
  idempotencyKey: string
  createdAt: Date
  isAging: boolean
}

export type PlannedSalesOrderAssignment = {
  index: number
  id: string
  salesOrderId: string
  warehouseIndex: number
  assignedByOwnerIndex: number
  notes: string
  createdAt: Date
}

export type MovementTypeCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
export type MovementRefTypeCode = 0 | 1 | 2 | 3 | 4 | 5

export const MOVEMENT_TYPE_BY_CODE: readonly InventoryMovementType[] = [
  'receipt',
  'putaway',
  'pick',
  'pack',
  'ship',
  'transfer',
  'adjust',
  'cycle_count',
  'return_receive',
] as const

export const MOVEMENT_REF_TYPE_BY_CODE: readonly InventoryMovementReferenceType[] = [
  'po',
  'so',
  'transfer',
  'manual',
  'qc',
  'rma',
] as const

export type CompactMovementStore = {
  length: number
  capacity: number
  typeCode: Uint8Array
  warehouseIndex: Uint16Array
  locationFromIndex: Int32Array
  locationToIndex: Int32Array
  variantIndex: Int32Array
  lotIndex: Int32Array
  bucketIndex: Int32Array
  /** Signed integer quantity (all perf-seed movements use integer quantities formatted to 4 decimals). */
  quantity: Int32Array
  refTypeCode: Uint8Array
  /** Source entity index (receivingLine/putaway/assignment/synthetic) depending on refKind. */
  refKind: Uint8Array
  refIndex: Int32Array
  performedOffsetSec: Int32Array
  receivedOffsetSec: Int32Array
  ownerIndex: Uint16Array
}

export const MOVEMENT_REF_KIND = {
  synthetic: 0,
  receivingLine: 1,
  putawayTask: 2,
  salesOrderAssignment: 3,
} as const
