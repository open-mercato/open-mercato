import { promises as fs } from 'node:fs'
import path from 'node:path'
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
  resolveResumeAnchor,
  seedIdentityBaseSchema,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
  writeSeedState,
  type ResumeDecision as SharedResumeDecision,
  type SeedStateFile,
} from '@open-mercato/shared/lib/perfSeed'
import { MANIFEST_COUNT_KEYS, emptyManifestCounts, type ManifestCounts } from './types'

export {
  CATALOG_FILE_NAME,
  MANIFEST_FILE_NAME,
  STATE_FILE_NAME,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  markInsertFinished,
  pendingBatchRanges,
  resolveResumeAnchor,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
  writeSeedState,
}

export const CUSTOMERS_SUITE = 'customers' as const

const countsSchema = z.object(
  Object.fromEntries(MANIFEST_COUNT_KEYS.map((key) => [key, z.number().int().nonnegative()])) as Record<
    (typeof MANIFEST_COUNT_KEYS)[number],
    z.ZodNumber
  >,
)

export const seedIdentitySchema = seedIdentityBaseSchema.extend({
  suite: z.literal(CUSTOMERS_SUITE),
  entityCount: z.number().int().positive(),
})

export type SeedIdentity = z.infer<typeof seedIdentitySchema>

export const seedProgressSchema = z.object({
  nextEntityIndex: z.number().int().nonnegative(),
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
  'entityCount',
]

export function describeIdentityMismatch(saved: SeedIdentity, requested: SeedIdentity): string[] {
  return describeSharedIdentityMismatch(saved, requested, IDENTITY_KEYS)
}

export function decideResume(
  existing: SeedState | null,
  requested: SeedIdentity,
  resume: boolean,
): ResumeDecision {
  return decideSharedResume(existing, requested, resume, {
    identityKeys: IDENTITY_KEYS,
    progressLimits: { nextEntityIndex: requested.entityCount },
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
    initialProgress: { nextEntityIndex: 0 },
    initialCounts: emptyManifestCounts(),
    baseline,
    inputsChecksum,
    now,
  })
}

export function advanceState(
  state: SeedState,
  nextEntityIndex: number,
  batchCounts: Partial<ManifestCounts>,
  now: Date,
): SeedState {
  return advanceSeedState(state, {
    progress: { nextEntityIndex },
    countDelta: batchCounts,
    now,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isLegacyCustomersSeedState(value: unknown): boolean {
  if (!isRecord(value) || value.version !== 1) return false
  if (!isRecord(value.identity) || typeof value.identity.suite === 'string') return false
  return typeof value.nextEntityIndex === 'number' && value.progress === undefined
}

export async function readSeedState(outDir: string): Promise<SeedState | null> {
  const filePath = path.join(outDir, STATE_FILE_NAME)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`[internal] perfSeed: invalid seed checkpoint at ${filePath}: ${detail}`)
  }
  if (isLegacyCustomersSeedState(parsedJson)) {
    throw new Error(
      `Pre-migration seed checkpoint at ${filePath} uses the legacy customers perfSeed format (before the shared perfSeed kit migration) and cannot be resumed because deterministic IDs changed. Remove the old output directory and re-seed in a fresh test scope.`,
    )
  }
  const parsed = seedStateSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new Error(`[internal] perfSeed: invalid seed checkpoint at ${filePath}: ${parsed.error.message}`)
  }
  return parsed.data
}
