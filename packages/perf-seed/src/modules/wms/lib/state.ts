import { z } from 'zod'
import {
  advanceSeedState,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  createInitialSeedState,
  createSeedStateSchema,
  decideResume,
  linkedPoolsFingerprint,
  markInsertFinished,
  pendingBatchRanges,
  readSeedState,
  resolveResumeAnchor,
  seedIdentityBaseSchema,
  writeCatalog,
  writeManifest,
  writeSeedState,
  type LinkedReferencePool,
  type ResumeDecision,
} from '@open-mercato/shared/lib/perfSeed'
import {
  emptyWmsManifestCounts,
  emptyWmsSeedProgress,
  type WmsCatalogInputFlags,
  type WmsManifestCounts,
  type WmsReferenceMode,
  type WmsSeedIdentity,
  type WmsSeedPhase,
  type WmsSeedProgress,
  type WmsSeedState,
} from './types'

export {
  advanceSeedState,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  markInsertFinished,
  pendingBatchRanges,
  resolveResumeAnchor,
  writeCatalog,
  writeManifest,
  writeSeedState,
  type ResumeDecision,
}

export const wmsSeedIdentitySchema = seedIdentityBaseSchema.extend({
  referenceMode: z.enum(['standalone', 'linked']),
})

export const wmsSeedProgressSchema = z.object({
  topology: z.number().int().nonnegative(),
  profiles: z.number().int().nonnegative(),
  lots: z.number().int().nonnegative(),
  asns: z.number().int().nonnegative(),
  putaway: z.number().int().nonnegative(),
  movements: z.number().int().nonnegative(),
  balances: z.number().int().nonnegative(),
  reservations: z.number().int().nonnegative(),
  assignments: z.number().int().nonnegative(),
})

export const wmsManifestCountsSchema = z.object({
  wms_warehouses: z.number().int().nonnegative(),
  wms_warehouse_zones: z.number().int().nonnegative(),
  wms_warehouse_locations: z.number().int().nonnegative(),
  wms_product_inventory_profiles: z.number().int().nonnegative(),
  wms_inventory_lots: z.number().int().nonnegative(),
  wms_asns: z.number().int().nonnegative(),
  wms_receiving_lines: z.number().int().nonnegative(),
  wms_putaway_tasks: z.number().int().nonnegative(),
  wms_inventory_movements: z.number().int().nonnegative(),
  wms_inventory_balances: z.number().int().nonnegative(),
  wms_inventory_reservations: z.number().int().nonnegative(),
  wms_sales_order_warehouse_assignments: z.number().int().nonnegative(),
})

export const wmsSeedStateSchema = createSeedStateSchema({
  identity: wmsSeedIdentitySchema,
  progress: wmsSeedProgressSchema,
  counts: wmsManifestCountsSchema,
})

export const WMS_IDENTITY_KEYS: readonly (keyof WmsSeedIdentity)[] = [
  'suite',
  'profile',
  'tier',
  'seed',
  'anchor',
  'scale',
  'tenantId',
  'organizationId',
  'referenceMode',
]

export function computeWmsInputsChecksum(input: {
  owners: readonly string[]
  encryptionEnabled: boolean
  hasExistingPrimaryWarehouse: boolean
  referenceMode: WmsReferenceMode
  catalogInputs: WmsCatalogInputFlags
  linkedPools?: readonly LinkedReferencePool<unknown>[] | null
}): string {
  const sanitizedPools = input.linkedPools?.map((pool) => ({
    ...pool,
    // Omit machine-local absolute catalogPath so checksums stay stable across machines
    catalogPath: undefined,
  }))
  return computeInputsChecksum({
    refs: {
      owners: [...input.owners],
      hasExistingPrimaryWarehouse: input.hasExistingPrimaryWarehouse,
    },
    encryptionEnabled: input.encryptionEnabled,
    extra: {
      referenceMode: input.referenceMode,
      catalogInputs: {
        catalog: input.catalogInputs.catalog,
        sales: input.catalogInputs.sales,
        customers: input.catalogInputs.customers,
      },
      linkedPoolsFingerprint: sanitizedPools && sanitizedPools.length > 0
        ? linkedPoolsFingerprint(sanitizedPools)
        : null,
    },
  })
}

export async function readWmsSeedState(outDir: string): Promise<WmsSeedState | null> {
  return readSeedState<WmsSeedState>(outDir, wmsSeedStateSchema)
}

export function decideWmsResume(
  existing: WmsSeedState | null,
  requested: WmsSeedIdentity,
  resume: boolean,
  progressLimits?: Record<WmsSeedPhase, number>,
): ResumeDecision<WmsSeedState> {
  return decideResume(existing, requested, resume, {
    identityKeys: WMS_IDENTITY_KEYS,
    progressLimits,
  })
}

export function createInitialWmsSeedState(input: {
  identity: WmsSeedIdentity
  baseline: WmsManifestCounts
  inputsChecksum: string
  now: Date
}): WmsSeedState {
  return createInitialSeedState<WmsSeedIdentity, WmsSeedProgress, WmsManifestCounts>({
    identity: input.identity,
    initialProgress: emptyWmsSeedProgress(),
    initialCounts: emptyWmsManifestCounts(),
    baseline: input.baseline,
    inputsChecksum: input.inputsChecksum,
    now: input.now,
  })
}
