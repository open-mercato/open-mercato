import { z } from 'zod'
import {
  advanceSeedState,
  CATALOG_FILE_NAME,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  createInitialSeedState,
  createSeedStateSchema,
  decideResume as decideSharedResume,
  describeIdentityMismatch as describeSharedIdentityMismatch,
  MANIFEST_FILE_NAME,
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
  type ResumeDecision as SharedResumeDecision,
  type SeedStateFile,
} from '@open-mercato/shared/lib/perfSeed'
import { emptyManifestCounts, MANIFEST_COUNT_KEYS, type ManifestCounts } from './types'

export {
  CATALOG_FILE_NAME,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  MANIFEST_FILE_NAME,
  markInsertFinished,
  pendingBatchRanges,
  resolveResumeAnchor,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
}

const countsSchema = z.object(
  Object.fromEntries(MANIFEST_COUNT_KEYS.map((key) => [key, z.number().int().nonnegative()])) as Record<
    (typeof MANIFEST_COUNT_KEYS)[number],
    z.ZodNumber
  >,
)

export const seedIdentitySchema = seedIdentityBaseSchema.extend({
  suite: z.literal('catalog'),
  productCount: z.number().int().positive(),
  serviceCount: z.number().int().positive(),
})

export type SeedIdentity = z.infer<typeof seedIdentitySchema>

export const seedProgressSchema = z.object({
  nextProductIndex: z.number().int().nonnegative(),
  nextServiceIndex: z.number().int().nonnegative(),
})

export type SeedProgress = z.infer<typeof seedProgressSchema>

export const seedStateSchema = createSeedStateSchema({
  identity: seedIdentitySchema,
  progress: seedProgressSchema,
  counts: countsSchema,
})

export type SeedState = SeedStateFile<SeedIdentity, SeedProgress, ManifestCounts>
export type ResumeDecision = SharedResumeDecision<SeedState>

const IDENTITY_KEYS: ReadonlyArray<keyof SeedIdentity> = [
  'suite',
  'profile',
  'tier',
  'seed',
  'anchor',
  'scale',
  'tenantId',
  'organizationId',
  'productCount',
  'serviceCount',
]

export function describeIdentityMismatch(saved: SeedIdentity, requested: SeedIdentity): string[] {
  return describeSharedIdentityMismatch(saved, requested, IDENTITY_KEYS)
}

export function decideResume(existing: SeedState | null, requested: SeedIdentity, resume: boolean): ResumeDecision {
  return decideSharedResume(existing, requested, resume, {
    identityKeys: IDENTITY_KEYS,
    progressLimits: {
      nextProductIndex: requested.productCount,
      nextServiceIndex: requested.serviceCount,
    },
  })
}

export function createInitialState(
  identity: SeedIdentity,
  baseline: ManifestCounts,
  inputsChecksum: string,
  now: Date,
): SeedState {
  return createInitialSeedState({
    identity,
    initialProgress: { nextProductIndex: 0, nextServiceIndex: 0 },
    initialCounts: emptyManifestCounts(),
    baseline,
    inputsChecksum,
    now,
  })
}

export function advanceProductState(
  state: SeedState,
  nextProductIndex: number,
  batchDelta: Partial<ManifestCounts>,
  now: Date,
): SeedState {
  return advanceSeedState(state, {
    progress: { nextProductIndex },
    countDelta: batchDelta,
    now,
  })
}

export function advanceServiceState(
  state: SeedState,
  nextServiceIndex: number,
  insertedServices: number,
  now: Date,
): SeedState {
  return advanceSeedState(state, {
    progress: { nextServiceIndex },
    countDelta: { services: insertedServices },
    now,
  })
}

export async function readSeedState(outDir: string): Promise<SeedState | null> {
  return readSharedSeedState<SeedState>(outDir, seedStateSchema)
}

export async function writeSeedState(outDir: string, state: SeedState): Promise<void> {
  await writeSharedSeedState(outDir, state)
}
