import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  PERF_TIERS,
  type BatchRange,
  type LinkedReferenceSummary,
  type PerfManifestBase,
  type PerfTier,
  type SeedIdentityBase,
  type SeedScope,
  type SeedStateFile,
} from './types'

export const STATE_FILE_NAME = 'seed-state.json'
export const MANIFEST_FILE_NAME = 'manifest.json'
export const CATALOG_FILE_NAME = 'catalog.json'

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/

export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? 'null' : canonicalJson(entry))).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function computeSha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function computeInputsChecksum(input: {
  refs: unknown
  encryptionEnabled: boolean
  extra?: Record<string, unknown>
}): string {
  const payload: Record<string, unknown> = {
    refs: input.refs,
    encryptionEnabled: input.encryptionEnabled,
  }
  if (input.extra !== undefined) {
    payload.extra = input.extra
  }
  return computeSha256Hex(payload)
}

export function computeManifestChecksum(input: {
  suite: string
  profile: string
  tier: PerfTier
  seed: number
  anchor: string
  scale: number
  counts: Record<string, number>
  linkedReferences?: Record<string, LinkedReferenceSummary>
  extra?: Record<string, unknown>
}): string {
  const payload: Record<string, unknown> = {
    suite: input.suite,
    profile: input.profile,
    tier: input.tier,
    seed: input.seed,
    anchor: input.anchor,
    scale: input.scale,
    counts: input.counts,
  }
  if (input.linkedReferences && Object.keys(input.linkedReferences).length > 0) {
    payload.linkedReferences = input.linkedReferences
  }
  if (input.extra !== undefined) {
    payload.extra = input.extra
  }
  return computeSha256Hex(payload)
}

export function buildManifestBase<TCounts extends Record<string, number>>(input: {
  suite: string
  profile: string
  tier: PerfTier
  seed: number
  anchor: string
  scale: number
  scope: SeedScope
  counts: TCounts
  linkedReferences?: Record<string, LinkedReferenceSummary>
  extraChecksumInputs?: Record<string, unknown>
  startedAt: string
  finishedAt: Date
}): PerfManifestBase<TCounts> {
  const startedMs = Date.parse(input.startedAt)
  const hasLinkedReferences = Boolean(input.linkedReferences && Object.keys(input.linkedReferences).length > 0)
  const checksum = computeManifestChecksum({
    suite: input.suite,
    profile: input.profile,
    tier: input.tier,
    seed: input.seed,
    anchor: input.anchor,
    scale: input.scale,
    counts: input.counts,
    linkedReferences: hasLinkedReferences ? input.linkedReferences : undefined,
    extra: input.extraChecksumInputs,
  })
  return {
    version: 1,
    suite: input.suite,
    profile: input.profile,
    tier: input.tier,
    seed: input.seed,
    anchor: input.anchor,
    scale: input.scale,
    tenantId: input.scope.tenantId,
    organizationId: input.scope.organizationId,
    checksum,
    counts: input.counts,
    ...(hasLinkedReferences ? { linkedReferences: input.linkedReferences } : {}),
    startedAt: input.startedAt,
    finishedAt: input.finishedAt.toISOString(),
    durationMs: Number.isFinite(startedMs) ? Math.max(0, input.finishedAt.getTime() - startedMs) : 0,
  }
}

export const seedIdentityBaseSchema = z.object({
  suite: z.string().min(1),
  profile: z.string().min(1),
  tier: z.enum(PERF_TIERS),
  seed: z.number().int(),
  anchor: z.string().min(1),
  scale: z.number().positive(),
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
})

export const seedStateFileSchema = z.object({
  version: z.literal(1),
  identity: seedIdentityBaseSchema.passthrough(),
  progress: z.record(z.string(), z.number().int().nonnegative()),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  baseline: z.record(z.string(), z.number().int().nonnegative()),
  inputsChecksum: z.string().regex(SHA256_HEX_REGEX),
  startedAt: z.string(),
  updatedAt: z.string(),
  insertFinishedAt: z.string().nullable(),
})

export function createSeedStateSchema<
  TIdentity extends z.ZodType,
  TProgress extends z.ZodType,
  TCounts extends z.ZodType,
>(schemas: {
  identity: TIdentity
  progress: TProgress
  counts: TCounts
}) {
  return z.object({
    version: z.literal(1),
    identity: schemas.identity,
    progress: schemas.progress,
    counts: schemas.counts,
    baseline: schemas.counts,
    inputsChecksum: z.string().regex(SHA256_HEX_REGEX),
    startedAt: z.string(),
    updatedAt: z.string(),
    insertFinishedAt: z.string().nullable(),
  })
}

export type ResumeDecision<TState extends SeedStateFile = SeedStateFile> =
  | { kind: 'fresh'; notice: string | null }
  | { kind: 'resume'; state: TState }
  | { kind: 'error'; message: string }

export function describeIdentityMismatch(
  saved: Record<string, unknown>,
  requested: Record<string, unknown>,
  keys?: readonly string[],
): string[] {
  const compareKeys =
    keys ??
    Array.from(new Set([...Object.keys(saved), ...Object.keys(requested)])).sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    )
  return compareKeys
    .filter((key) => saved[key] !== requested[key])
    .map((key) => `${key}: checkpoint=${String(saved[key])} requested=${String(requested[key])}`)
}

export function decideResume<TState extends SeedStateFile>(
  existing: TState | null,
  requested: TState['identity'],
  resume: boolean,
  options: {
    identityKeys?: readonly string[]
    progressLimits?: Record<string, number>
  } = {},
): ResumeDecision<TState> {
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
  const mismatches = describeIdentityMismatch(
    existing.identity as Record<string, unknown>,
    requested as Record<string, unknown>,
    options.identityKeys,
  )
  if (mismatches.length > 0) {
    return {
      kind: 'error',
      message: `Checkpoint does not match the requested run (${mismatches.join('; ')}).`,
    }
  }
  if (options.progressLimits) {
    for (const [key, limit] of Object.entries(options.progressLimits)) {
      const value = existing.progress[key] ?? 0
      if (value < 0 || value > limit) {
        return {
          kind: 'error',
          message: `Checkpoint progress for "${key}" (${value}) exceeds the size of the dataset (${limit}).`,
        }
      }
    }
  }
  return { kind: 'resume', state: existing }
}

export function resolveResumeAnchor(
  existing: Pick<SeedStateFile, 'identity'> | null,
  options: { resume: boolean; anchor: string; anchorProvided: boolean },
): string {
  if (existing && options.resume && !options.anchorProvided) {
    return existing.identity.anchor
  }
  return options.anchor
}

export type GuardResult = { ok: true } | { ok: false; message: string }

export function checkNonEmptyGuard(input: {
  decisionKind: 'fresh' | 'resume'
  existingCount: number
  allowNonEmpty: boolean
  tableLabel?: string
}): GuardResult {
  if (input.decisionKind === 'resume' || input.existingCount <= 0 || input.allowNonEmpty) {
    return { ok: true }
  }
  const target = input.tableLabel ?? 'records'
  return {
    ok: false,
    message: `Target tenant/org already contains ${input.existingCount} ${target}; seed-perf is intended for dedicated test tenants. Pass --allow-non-empty to seed into a non-empty tenant or --resume to continue an interrupted run.`,
  }
}

export function checkInputsChecksumGuard(input: {
  decisionKind: 'fresh' | 'resume'
  savedChecksum: string | undefined
  currentChecksum: string
  detail?: string
}): GuardResult {
  if (input.decisionKind !== 'resume') {
    return { ok: true }
  }
  if (!input.savedChecksum) {
    return {
      ok: false,
      message: 'This checkpoint predates input verification and cannot be safely resumed.',
    }
  }
  if (input.savedChecksum !== input.currentChecksum) {
    const suffix = input.detail ? ` (${input.detail})` : ''
    return {
      ok: false,
      message: `Checkpoint inputs changed since the original run${suffix}. Restore the original inputs to resume.`,
    }
  }
  return { ok: true }
}

export function checkFreshCollisionGuard(input: {
  decisionKind: 'fresh' | 'resume'
  existingRowCount: number
  conflictingKeys?: readonly string[]
  detail?: string
}): GuardResult {
  if (input.decisionKind !== 'fresh' || input.existingRowCount <= 0) {
    return { ok: true }
  }
  const keySummary = input.conflictingKeys?.length ? ` (${input.conflictingKeys.join(', ')})` : ''
  const detail = input.detail ?? 'This profile and seed already have rows in the selected scope'
  return {
    ok: false,
    message: `${detail}${keySummary}. Resume the original checkpoint or target a fresh tenant/organization.`,
  }
}

export function createInitialSeedState<
  TIdentity extends SeedIdentityBase,
  TProgress extends Record<string, number>,
  TCounts extends Record<string, number>,
>(input: {
  identity: TIdentity
  initialProgress: TProgress
  initialCounts: TCounts
  baseline: TCounts
  inputsChecksum: string
  now: Date
}): SeedStateFile<TIdentity, TProgress, TCounts> {
  const timestamp = input.now.toISOString()
  return {
    version: 1,
    identity: input.identity,
    progress: { ...input.initialProgress },
    counts: { ...input.initialCounts },
    baseline: { ...input.baseline },
    inputsChecksum: input.inputsChecksum,
    startedAt: timestamp,
    updatedAt: timestamp,
    insertFinishedAt: null,
  }
}

export function advanceSeedState<
  TIdentity extends SeedIdentityBase,
  TProgress extends Record<string, number>,
  TCounts extends Record<string, number>,
>(
  state: SeedStateFile<TIdentity, TProgress, TCounts>,
  input: {
    progress?: Partial<TProgress>
    countDelta?: Partial<TCounts>
    now: Date
  },
): SeedStateFile<TIdentity, TProgress, TCounts> {
  const nextProgress = { ...state.progress, ...(input.progress ?? {}) }
  const nextCounts = { ...state.counts }
  if (input.countDelta) {
    for (const [key, delta] of Object.entries(input.countDelta) as Array<[keyof TCounts, number | undefined]>) {
      if (delta === undefined) continue
      nextCounts[key] = ((nextCounts[key] ?? 0) + delta) as TCounts[keyof TCounts]
    }
  }
  return {
    ...state,
    progress: nextProgress,
    counts: nextCounts,
    updatedAt: input.now.toISOString(),
  }
}

export function markInsertFinished<TState extends SeedStateFile>(state: TState, now: Date): TState {
  if (state.insertFinishedAt) return state
  const timestamp = now.toISOString()
  return {
    ...state,
    updatedAt: timestamp,
    insertFinishedAt: timestamp,
  }
}

export function pendingBatchRanges(nextIndex: number, totalCount: number, batchSize: number): BatchRange[] {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`[internal] perfSeed: batchSize must be a positive integer (received ${batchSize})`)
  }
  const ranges: BatchRange[] = []
  for (let start = Math.max(0, nextIndex); start < totalCount; start += batchSize) {
    ranges.push({ start, end: Math.min(totalCount, start + batchSize) })
  }
  return ranges
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await fs.rename(temporary, filePath)
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function readJsonFile<T = unknown>(filePath: string, schema?: z.ZodType<T>): Promise<T> {
  const raw = await fs.readFile(filePath, 'utf8')
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`[internal] perfSeed: invalid JSON file at ${filePath}: ${detail}`)
  }
  if (!schema) return parsedJson as T
  const validated = schema.safeParse(parsedJson)
  if (!validated.success) {
    throw new Error(`[internal] perfSeed: invalid JSON file at ${filePath}: ${validated.error.message}`)
  }
  return validated.data
}

export async function readSeedState<TState extends SeedStateFile = SeedStateFile>(
  outDir: string,
  schema?: z.ZodType<TState>,
): Promise<TState | null> {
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
  const validator = (schema ?? seedStateFileSchema) as z.ZodType<TState>
  const parsed = validator.safeParse(parsedJson)
  if (!parsed.success) {
    throw new Error(`[internal] perfSeed: invalid seed checkpoint at ${filePath}: ${parsed.error.message}`)
  }
  return parsed.data
}

export async function writeSeedState(outDir: string, state: SeedStateFile): Promise<string> {
  const filePath = path.join(outDir, STATE_FILE_NAME)
  await writeJsonAtomic(filePath, state)
  return filePath
}

export async function writeManifest(outDir: string, manifest: PerfManifestBase): Promise<string> {
  const filePath = path.join(outDir, MANIFEST_FILE_NAME)
  await writeJsonAtomic(filePath, manifest)
  return filePath
}

export async function writeCatalog(outDir: string, catalog: unknown): Promise<string> {
  const filePath = path.join(outDir, CATALOG_FILE_NAME)
  await writeJsonAtomic(filePath, catalog)
  return filePath
}
