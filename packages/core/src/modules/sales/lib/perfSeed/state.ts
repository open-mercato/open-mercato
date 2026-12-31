import { promises as fs } from 'node:fs'
import path from 'node:path'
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

const legacySeedIdentitySchema = seedIdentityBaseSchema.extend({
  suite: z.literal('sales'),
  orderCount: z.number().int().positive(),
  quoteCount: z.number().int().nonnegative(),
}).strict()

const legacySeedStateSchema = z.object({
  version: z.literal(1),
  identity: legacySeedIdentitySchema,
  nextOrderIndex: z.number().int().nonnegative(),
  nextQuoteIndex: z.number().int().nonnegative(),
  counts: countsSchema,
  baseline: countsSchema,
  inputsChecksum: z.string().regex(/^[0-9a-f]{64}$/),
  startedAt: z.string(),
  updatedAt: z.string(),
  insertFinishedAt: z.string().nullable(),
}).strict()

const legacySeedStates = new WeakSet<SeedState>()

export function isLegacySeedState(state: SeedState | null | undefined): boolean {
  return Boolean(state && legacySeedStates.has(state))
}

export function computeLegacySalesInputsChecksum(input: {
  refs: SeedRefs
  encryptionEnabled: boolean
}): string {
  return computeInputsChecksum({
    refs: input.refs,
    encryptionEnabled: input.encryptionEnabled,
  })
}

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

  const parsed = seedStateSchema.strict().safeParse(parsedJson)
  if (parsed.success) {
    return parsed.data
  }

  const legacyParsed = legacySeedStateSchema.safeParse(parsedJson)
  if (legacyParsed.success) {
    const legacy = legacyParsed.data
    const normalized: SeedState = {
      version: 1,
      identity: {
        ...legacy.identity,
        referenceMode: 'standalone',
      },
      progress: {
        orders: legacy.nextOrderIndex,
        quotes: legacy.nextQuoteIndex,
      },
      counts: legacy.counts,
      baseline: legacy.baseline,
      inputsChecksum: legacy.inputsChecksum,
      startedAt: legacy.startedAt,
      updatedAt: legacy.updatedAt,
      insertFinishedAt: legacy.insertFinishedAt,
    }
    legacySeedStates.add(normalized)
    return normalized
  }

  throw new Error(`[internal] perfSeed: invalid seed checkpoint at ${filePath}: ${parsed.error.message}`)
}

export async function writeSeedState(outDir: string, state: SeedState): Promise<void> {
  await writeSharedSeedState(outDir, state)
}
