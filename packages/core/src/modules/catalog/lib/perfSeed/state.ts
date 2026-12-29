import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  CATALOG_FILE_NAME,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  createSeedStateSchema,
  describeIdentityMismatch as describeSharedIdentityMismatch,
  MANIFEST_FILE_NAME,
  pendingBatchRanges,
  resolveResumeAnchor,
  seedIdentityBaseSchema,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
  type SeedStateFile,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_PROFILE_IDS } from './profile'
import { emptyManifestCounts, MANIFEST_COUNT_KEYS, type ManifestCounts } from './types'

export {
  CATALOG_FILE_NAME,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  MANIFEST_FILE_NAME,
  pendingBatchRanges,
  resolveResumeAnchor,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
}

export const CATALOG_SEED_STATE_VERSION = 2 as const

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/

const countsSchema = z.object(
  Object.fromEntries(MANIFEST_COUNT_KEYS.map((key) => [key, z.number().int().nonnegative()])) as Record<
    (typeof MANIFEST_COUNT_KEYS)[number],
    z.ZodNumber
  >,
)

export const seedIdentitySchema = seedIdentityBaseSchema.extend({
  suite: z.literal('catalog'),
  profile: z.enum(PERF_PROFILE_IDS),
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
}).extend({
  version: z.literal(CATALOG_SEED_STATE_VERSION),
})

export type SeedState = Omit<SeedStateFile<SeedIdentity, SeedProgress, ManifestCounts>, 'version'> & {
  version: typeof CATALOG_SEED_STATE_VERSION
}

export type ResumeDecision =
  | { kind: 'fresh'; notice: string | null }
  | { kind: 'resume'; state: SeedState }
  | { kind: 'error'; message: string }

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

export function isLegacyV1SeedState(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.version === 1) return true
  const identity = record.identity
  if (identity && typeof identity === 'object' && !Array.isArray(identity)) {
    if ((identity as Record<string, unknown>).profile === 'perf-v1') return true
  }
  return false
}

export function describeIdentityMismatch(saved: SeedIdentity, requested: SeedIdentity): string[] {
  return describeSharedIdentityMismatch(saved, requested, IDENTITY_KEYS)
}

export function decideResume(existing: SeedState | null, requested: SeedIdentity, resume: boolean): ResumeDecision {
  if (!existing) {
    return {
      kind: 'fresh',
      notice: resume ? 'No checkpoint found in the output directory; starting a fresh run.' : null,
    }
  }
  if (!resume) {
    return {
      kind: 'error',
      message: 'A checkpoint already exists in the output directory. Pass --resume to continue it, or use a different --out-dir.',
    }
  }
  if (!existing.inputsChecksum || !SHA256_HEX_REGEX.test(existing.inputsChecksum)) {
    return {
      kind: 'error',
      message: 'This checkpoint predates input verification and cannot be safely resumed.',
    }
  }
  const mismatches = describeIdentityMismatch(existing.identity, requested)
  if (mismatches.length > 0) {
    return {
      kind: 'error',
      message: `Checkpoint does not match the requested run (${mismatches.join('; ')}).`,
    }
  }
  const progressLimits: Record<keyof SeedProgress, number> = {
    nextProductIndex: requested.productCount,
    nextServiceIndex: requested.serviceCount,
  }
  for (const [key, limit] of Object.entries(progressLimits) as Array<[keyof SeedProgress, number]>) {
    const value = existing.progress[key] ?? 0
    if (value < 0 || value > limit) {
      return {
        kind: 'error',
        message: `Checkpoint progress for "${key}" (${value}) exceeds the size of the dataset (${limit}).`,
      }
    }
  }
  return { kind: 'resume', state: existing }
}

export function createInitialState(
  identity: SeedIdentity,
  baseline: ManifestCounts,
  inputsChecksum: string,
  now: Date,
): SeedState {
  const timestamp = now.toISOString()
  return {
    version: CATALOG_SEED_STATE_VERSION,
    identity,
    progress: { nextProductIndex: 0, nextServiceIndex: 0 },
    counts: emptyManifestCounts(),
    baseline: { ...baseline },
    inputsChecksum,
    startedAt: timestamp,
    updatedAt: timestamp,
    insertFinishedAt: null,
  }
}

export function advanceProductState(
  state: SeedState,
  nextProductIndex: number,
  batchDelta: Partial<ManifestCounts>,
  now: Date,
): SeedState {
  const counts: ManifestCounts = { ...state.counts }
  for (const [key, delta] of Object.entries(batchDelta) as Array<[keyof ManifestCounts, number | undefined]>) {
    if (delta === undefined) continue
    counts[key] += delta
  }
  return {
    ...state,
    progress: { ...state.progress, nextProductIndex },
    counts,
    updatedAt: now.toISOString(),
  }
}

export function advanceServiceState(
  state: SeedState,
  nextServiceIndex: number,
  insertedServices: number,
  now: Date,
): SeedState {
  return {
    ...state,
    progress: { ...state.progress, nextServiceIndex },
    counts: {
      ...state.counts,
      services: state.counts.services + insertedServices,
    },
    updatedAt: now.toISOString(),
  }
}

export function markInsertFinished(state: SeedState, now: Date): SeedState {
  if (state.insertFinishedAt) return state
  const timestamp = now.toISOString()
  return {
    ...state,
    updatedAt: timestamp,
    insertFinishedAt: timestamp,
  }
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
  if (isLegacyV1SeedState(parsedJson)) {
    const identity = (parsedJson as Record<string, unknown>).identity
    const legacyProfile =
      identity && typeof identity === 'object' && !Array.isArray(identity) && typeof (identity as Record<string, unknown>).profile === 'string'
        ? String((identity as Record<string, unknown>).profile)
        : 'perf-v1'
    throw new Error(
      `Legacy catalog seed-perf v1 checkpoint at ${filePath} (profile=${legacyProfile}) was retired when catalog seed-perf migrated to perf-v2 (shared kit PRNG/IDs and checkpoint format v2) and cannot be resumed. Target a clean tenant/organization and a fresh --out-dir, then re-run mercato catalog seed-perf with --profile perf-v2.`,
    )
  }
  const parsed = seedStateSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new Error(`[internal] perfSeed: invalid seed checkpoint at ${filePath}: ${parsed.error.message}`)
  }
  return parsed.data
}

export async function writeSeedState(outDir: string, state: SeedState): Promise<void> {
  await writeJsonAtomic(path.join(outDir, STATE_FILE_NAME), state)
}
