import { z } from 'zod'
import {
  advanceSeedState,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  createInitialSeedState,
  createSeedStateSchema,
  decideResume as decideSharedResume,
  linkedPoolsFingerprint,
  markInsertFinished,
  pendingBatchRanges,
  readSeedState as readSharedSeedState,
  resolveResumeAnchor,
  seedIdentityBaseSchema,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
  writeSeedState as writeSharedSeedState,
  type ResumeDecision,
} from '@open-mercato/shared/lib/perfSeed'
import {
  emptyManifestCounts,
  MANIFEST_COUNT_KEYS,
  type LinkedReferencePool,
  type ManifestCounts,
  type SalesCatalogInputFlags,
  type SalesReferenceMode,
  type SeedRefs,
} from './types'

export {
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  markInsertFinished,
  pendingBatchRanges,
  resolveResumeAnchor,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
  type ResumeDecision,
}

const countsSchema = z.object(
  Object.fromEntries(MANIFEST_COUNT_KEYS.map((key) => [key, z.number().int().nonnegative()])) as Record<
    (typeof MANIFEST_COUNT_KEYS)[number],
    z.ZodNumber
  >,
)

export const seedIdentitySchema = seedIdentityBaseSchema.extend({
  suite: z.literal('sales'),
  orderCount: z.number().int().positive(),
  quoteCount: z.number().int().nonnegative(),
  referenceMode: z.enum(['standalone', 'linked']).default('standalone'),
})

export type SeedIdentity = z.infer<typeof seedIdentitySchema>

export const seedProgressSchema = z.object({
  orders: z.number().int().nonnegative(),
  quotes: z.number().int().nonnegative(),
})

export type SeedProgress = z.infer<typeof seedProgressSchema>

export const seedStateSchema = createSeedStateSchema({
  identity: seedIdentitySchema,
  progress: seedProgressSchema,
  counts: countsSchema,
})

export type SeedState = z.infer<typeof seedStateSchema>

export const SALES_IDENTITY_KEYS: readonly (keyof SeedIdentity)[] = [
  'suite',
  'profile',
  'tier',
  'seed',
  'anchor',
  'scale',
  'tenantId',
  'organizationId',
  'orderCount',
  'quoteCount',
  'referenceMode',
]

export function computeSalesInputsChecksum(input: {
  refs: SeedRefs
  encryptionEnabled: boolean
  referenceMode: SalesReferenceMode
  catalogInputs: SalesCatalogInputFlags
  linkedPools?: readonly LinkedReferencePool<unknown>[] | null
}): string {
  const sanitizedPools = input.linkedPools?.map((pool) => ({
    ...pool,
    // Omit machine-local absolute catalogPath so checksums stay portable across machines
    catalogPath: undefined,
  }))
  return computeInputsChecksum({
    refs: input.refs,
    encryptionEnabled: input.encryptionEnabled,
    extra: {
      referenceMode: input.referenceMode,
      catalogInputs: {
        customers: input.catalogInputs.customers,
        catalog: input.catalogInputs.catalog,
      },
      linkedPoolsFingerprint: sanitizedPools && sanitizedPools.length > 0
        ? linkedPoolsFingerprint(sanitizedPools)
        : null,
    },
  })
}

export function decideResume(
  existing: SeedState | null,
  requested: SeedIdentity,
  resume: boolean,
): ResumeDecision<SeedState> {
  return decideSharedResume(existing, requested, resume, {
    identityKeys: SALES_IDENTITY_KEYS,
    progressLimits: {
      orders: requested.orderCount,
      quotes: requested.quoteCount,
    },
  })
}

export function createInitialState(
  identity: SeedIdentity,
  baseline: ManifestCounts,
  inputsChecksum: string,
  now: Date,
): SeedState {
  return createInitialSeedState<SeedIdentity, SeedProgress, ManifestCounts>({
    identity,
    initialProgress: { orders: 0, quotes: 0 },
    initialCounts: emptyManifestCounts(),
    baseline,
    inputsChecksum,
    now,
  })
}

export function advanceOrderState(
  state: SeedState,
  nextOrderIndex: number,
  batchCounts: Partial<ManifestCounts>,
  now: Date,
): SeedState {
  return advanceSeedState(state, {
    progress: { orders: nextOrderIndex },
    countDelta: batchCounts,
    now,
  })
}

export function advanceQuoteState(
  state: SeedState,
  nextQuoteIndex: number,
  batchCounts: Partial<ManifestCounts>,
  now: Date,
): SeedState {
  return advanceSeedState(state, {
    progress: { quotes: nextQuoteIndex },
    countDelta: batchCounts,
    now,
  })
}

export async function readSeedState(outDir: string): Promise<SeedState | null> {
  return readSharedSeedState<SeedState>(outDir, seedStateSchema)
}

export async function writeSeedState(outDir: string, state: SeedState): Promise<void> {
  await writeSharedSeedState(outDir, state)
}
