import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { UniqueConstraintViolationException, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  AgentEvalAssertion,
  AgentEvalCase,
  AgentEvalSetSnapshot,
  type EvalSetSnapshotSource,
} from '../../data/entities'
import { EVAL_SET_SNAPSHOT_LATEST, evalCaseAssertionRefSchema, type EvalSetSnapshot } from '../../data/validators'
import { parseCaseAssertionRefs, resolveEffectiveAssertions } from './assertionResolution'
import { canonicalInputKey, canonicalJson } from './canonicalInputKey'
import { judgeRubricSchema, normalizeJudgeRubric, type JudgeRubric } from './judgeRubric'
import {
  applyRubricTuning,
  collectRubricRefs,
  ensureRubricLibrary,
  readRubricRef,
  resolveJudgeRubric,
  UNKNOWN_RUBRIC,
} from './rubrics'
import { parseScorerConfig, resolveScorerKey } from './registry'
import type { Json } from './types'
import type { StoredCaseMocks } from './caseMocks'

export const EVAL_SET_FORMAT = 'open-mercato.agent-eval-set' as const
export const EVAL_SET_FORMAT_VERSION = 1 as const
export const EVAL_SET_ID_NAMESPACE = 'bbeef26f-47cc-4b5a-8611-f45015ced67e'
export const DEFAULT_EVAL_SET_MAX_BYTES = 5242880
export const EVAL_SET_UNRESOLVED = 'eval_set_unresolved' as const
export const EVAL_SET_CASE_MISSING = 'eval_set_case_missing' as const

const jsonSchema: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonSchema),
    z.record(z.string(), jsonSchema),
  ]),
)

export const evalSetManifestAssertionSchema = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(100),
  scorerKey: z.string().min(1).max(100),
  type: z.enum(['deterministic', 'llm_judge']),
  severity: z.enum(['gate', 'warn']),
  title: z.string().min(1).max(200),
  config: jsonSchema,
  rubric: judgeRubricSchema.optional(),
})

export const evalSetManifestToolMockSchema = z.object({
  id: z.string().min(1),
  tool: z.string().min(1),
  match: z.enum(['strict', 'ordered', 'any']),
  args: jsonSchema.optional(),
  output: jsonSchema.optional(),
  error: z.string().min(1).optional(),
  required: z.boolean(),
})

export const evalSetManifestCaseSchema = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(200),
  name: z.string().nullable(),
  input: jsonSchema,
  expected: jsonSchema.nullable(),
  assertions: z.array(evalCaseAssertionRefSchema).nullable(),
  fixtures: z
    .object({ tools: z.string().min(1).optional(), model: z.string().min(1).optional() })
    .optional(),
  mocks: z.object({ tools: z.array(evalSetManifestToolMockSchema).min(1) }).optional(),
})

export const evalSetManifestSchema = z.object({
  format: z.literal(EVAL_SET_FORMAT),
  formatVersion: z.literal(EVAL_SET_FORMAT_VERSION),
  agentId: z.string().min(1).max(100),
  label: z.string().nullable(),
  source: z.enum(['db', 'file']),
  assertions: z.array(evalSetManifestAssertionSchema),
  cases: z.array(evalSetManifestCaseSchema),
})

export type EvalSetManifest = z.infer<typeof evalSetManifestSchema>
export type EvalSetManifestAssertion = z.infer<typeof evalSetManifestAssertionSchema>
export type EvalSetManifestCase = z.infer<typeof evalSetManifestCaseSchema>
export type EvalSetManifestToolMock = z.infer<typeof evalSetManifestToolMockSchema>

export type ManifestScope = { tenantId: string; organizationId: string }

export class EvalSetTooLargeError extends Error {
  readonly code = 'eval_set_too_large'

  constructor(
    readonly bytes: number,
    readonly maxBytes: number,
  ) {
    super(`[internal] eval set manifest is ${bytes} bytes, above the ${maxBytes}-byte limit (OM_AGENT_EVAL_SET_MAX_BYTES)`)
    this.name = 'EvalSetTooLargeError'
  }
}

export class EvalSetUnresolvedError extends Error {
  readonly code = EVAL_SET_UNRESOLVED

  constructor(readonly snapshot: string) {
    super(`[internal] eval set snapshot ${snapshot} is not known for this agent in this organization`)
    this.name = 'EvalSetUnresolvedError'
  }
}

function compareText(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function toJson(value: unknown): Json {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value)) as Json
}

function formatUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-')
}

export function uuidV5(namespace: string, name: string): string {
  const namespaceBytes = Buffer.from(namespace.replace(/-/g, ''), 'hex')
  const digest = createHash('sha1').update(namespaceBytes).update(Buffer.from(name, 'utf8')).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return formatUuid(bytes)
}

export function deterministicCaseId(agentId: string, key: string): string {
  return uuidV5(EVAL_SET_ID_NAMESPACE, `case:${agentId}:${key}`)
}

export function deterministicAssertionId(agentId: string, key: string): string {
  return uuidV5(EVAL_SET_ID_NAMESPACE, `assertion:${agentId}:${key}`)
}

export function resolveEvalSetMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OM_AGENT_EVAL_SET_MAX_BYTES
  if (!raw) return DEFAULT_EVAL_SET_MAX_BYTES
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_EVAL_SET_MAX_BYTES
}

export function normalizeManifest(manifest: EvalSetManifest): EvalSetManifest {
  const assertions = [...manifest.assertions].sort(
    (left, right) => compareText(left.key, right.key) || compareText(left.id, right.id),
  )
  const cases = [...manifest.cases]
    .sort((left, right) => compareText(left.key, right.key) || compareText(left.id, right.id))
    .map((entry) =>
      entry.assertions
        ? {
            ...entry,
            assertions: [...entry.assertions].sort((left, right) =>
              compareText(left.assertionId, right.assertionId),
            ),
          }
        : entry,
    )
  return { ...manifest, assertions, cases }
}

export function manifestByteSize(manifest: EvalSetManifest): number {
  return Buffer.byteLength(canonicalJson(normalizeManifest(manifest)), 'utf8')
}

export function assertManifestWithinCap(manifest: EvalSetManifest, maxBytes: number = resolveEvalSetMaxBytes()): void {
  const bytes = manifestByteSize(manifest)
  if (bytes > maxBytes) throw new EvalSetTooLargeError(bytes, maxBytes)
}

export function hashManifest(manifest: EvalSetManifest): string {
  return `sha256:${canonicalInputKey(normalizeManifest(manifest))}`
}

/**
 * Freezes the rubric a judge assertion runs with. A `{ rubricRef }` config is
 * resolved through the library for this agent here, so the manifest carries the
 * rubric body and a later library edit yields a new hash instead of silently
 * changing what a pinned dataset measures. An unknown ref freezes no rubric.
 */
export function frozenJudgeRubric(config: unknown, agentId: string, fallbackText: string): JudgeRubric | null {
  const resolution = resolveJudgeRubric(config, { agentId, fallbackText })
  return resolution.ok ? resolution.rubric : null
}

function manifestAssertionFrom(
  assertion: AgentEvalAssertion,
  scorerKey: string,
  agentId: string,
): EvalSetManifestAssertion {
  const frozen: EvalSetManifestAssertion = {
    id: assertion.id,
    key: assertion.key,
    scorerKey,
    type: assertion.type,
    severity: assertion.severity,
    title: assertion.title,
    config: toJson(assertion.config ?? {}),
  }
  if (assertion.type !== 'llm_judge') return frozen
  const rubric = frozenJudgeRubric(assertion.config, agentId, assertion.description?.trim() || assertion.title)
  return rubric ? { ...frozen, rubric } : frozen
}

function manifestCaseFrom(evalCase: AgentEvalCase): EvalSetManifestCase {
  const manifestCase: EvalSetManifestCase = {
    id: evalCase.id,
    key: evalCase.id,
    name: evalCase.name ?? null,
    input: toJson(evalCase.input),
    expected: evalCase.expected === undefined || evalCase.expected === null ? null : toJson(evalCase.expected),
    assertions:
      evalCase.assertions === undefined || evalCase.assertions === null
        ? null
        : parseCaseAssertionRefs(evalCase.assertions).map((ref) => ({
            assertionId: ref.assertionId,
            configOverride: ref.configOverride ?? null,
            disabled: ref.disabled === true,
          })),
  }
  // The key is absent (never null) without mocks, so hashes of existing sets do not change.
  if (evalCase.mocks) {
    manifestCase.mocks = { tools: (evalCase.mocks as StoredCaseMocks).tools as EvalSetManifestToolMock[] }
  }
  return manifestCase
}

export async function freezeManifest(
  em: EntityManager,
  scope: ManifestScope,
  options: { agentId: string; label?: string | null; maxBytes?: number; includeCaseVersions?: boolean },
): Promise<{ manifest: EvalSetManifest; version: string; caseVersions?: ReadonlyMap<string, string> }> {
  const { agentId } = options
  const cases = await findWithDecryption(
    em,
    AgentEvalCase,
    { ...scope, agentDefinitionId: agentId, status: 'approved', deletedAt: null },
    undefined,
    scope,
  )
  const assertions = await findWithDecryption(
    em,
    AgentEvalAssertion,
    { ...scope, appliesTo: { $in: [agentId, '*'] }, deletedAt: null },
    undefined,
    scope,
  )
  const effective = resolveEffectiveAssertions(assertions, [])
  await ensureRubricLibrary(collectRubricRefs(effective.map((entry) => entry.assertion.config)))

  const manifest = normalizeManifest({
    format: EVAL_SET_FORMAT,
    formatVersion: EVAL_SET_FORMAT_VERSION,
    agentId,
    label: options.label ?? null,
    source: 'db',
    assertions: effective.map((entry) => manifestAssertionFrom(entry.assertion, entry.scorerKey, agentId)),
    cases: cases.map(manifestCaseFrom),
  })
  assertManifestWithinCap(manifest, options.maxBytes ?? resolveEvalSetMaxBytes())
  return {
    manifest,
    version: hashManifest(manifest),
    ...(options.includeCaseVersions ? {
      caseVersions: new Map(cases.flatMap((entry) => entry.updatedAt instanceof Date
        ? [[entry.id, entry.updatedAt.toISOString()] as const]
        : [])),
    } : {}),
  }
}

export async function resolveSnapshotPin(
  em: EntityManager,
  scope: ManifestScope,
  agentId: string,
  snapshot: EvalSetSnapshot,
  options: { maxBytes?: number; includeCaseVersions?: boolean } = {},
): Promise<{ manifest: EvalSetManifest; version: string; caseVersions?: ReadonlyMap<string, string> }> {
  if (snapshot === EVAL_SET_SNAPSHOT_LATEST) return freezeManifest(em, scope, { agentId, ...options })
  const manifest = await resolveManifest(em, scope, agentId, snapshot)
  if (!manifest) throw new EvalSetUnresolvedError(snapshot)
  return { manifest, version: snapshot }
}

function verifiedBody(body: unknown, agentId: string, version: string): EvalSetManifest | null {
  const parsed = evalSetManifestSchema.safeParse(body)
  if (!parsed.success) return null
  if (parsed.data.agentId !== agentId) return null
  const normalized = normalizeManifest(parsed.data)
  return hashManifest(normalized) === version ? normalized : null
}

/** The plain (never encrypted) columns of a stored snapshot: everything but the manifest body. */
export type EvalSetSnapshotRef = {
  id: string
  version: string
  label: string | null
  source: EvalSetSnapshotSource | null
  caseCount: number
  assertionCount: number
}

const SNAPSHOT_REF_FIELDS = ['id', 'version', 'label', 'source', 'caseCount', 'assertionCount'] as const

function toSnapshotRef(row: Pick<AgentEvalSetSnapshot, (typeof SNAPSHOT_REF_FIELDS)[number]>): EvalSetSnapshotRef {
  return {
    id: row.id,
    version: row.version,
    label: row.label ?? null,
    source: row.source ?? null,
    caseCount: row.caseCount,
    assertionCount: row.assertionCount,
  }
}

async function findSnapshotRef(
  em: EntityManager,
  where: FilterQuery<AgentEvalSetSnapshot>,
): Promise<EvalSetSnapshotRef | null> {
  const row = await em.fork().findOne(AgentEvalSetSnapshot, where, { fields: [...SNAPSHOT_REF_FIELDS] })
  return row ? toSnapshotRef(row) : null
}

/**
 * Stores a frozen manifest once per (organization, agent, content hash) and
 * returns its row. A known hash is found through the unique index without reading
 * the body; a concurrent first freeze of the same manifest loses the insert race
 * on that index and re-reads the winner's row.
 */
export async function upsertEvalSetSnapshot(
  em: EntityManager,
  scope: ManifestScope,
  frozen: { manifest: EvalSetManifest; version: string },
): Promise<EvalSetSnapshotRef> {
  const key = { ...scope, agentDefinitionId: frozen.manifest.agentId, version: frozen.version }
  const existing = await findSnapshotRef(em, key)
  if (existing) return existing
  const writer = em.fork()
  const row = writer.create(AgentEvalSetSnapshot, {
    id: randomUUID(),
    ...key,
    label: frozen.manifest.label,
    source: frozen.manifest.source,
    caseCount: frozen.manifest.cases.length,
    assertionCount: frozen.manifest.assertions.length,
    caseIds: frozen.manifest.cases.map((manifestCase) => manifestCase.id),
    manifest: frozen.manifest,
  })
  try {
    writer.persist(row)
    await writer.flush()
  } catch (error) {
    if (!(error instanceof UniqueConstraintViolationException)) throw error
    const winner = await findSnapshotRef(em, key)
    if (winner) return winner
    throw error
  }
  return toSnapshotRef(row)
}

/** Snapshot metadata for a suite run, without decrypting the manifest body. */
export async function loadEvalSetSnapshotRef(
  em: EntityManager,
  scope: ManifestScope,
  snapshotId: string,
): Promise<EvalSetSnapshotRef | null> {
  return findSnapshotRef(em, { ...scope, id: snapshotId })
}

export type EvalSetSnapshotCaseLabel = { key: string; name: string | null }

const SNAPSHOT_CASE_LABELS_CACHE_MAX_ENTRIES = 256
const snapshotCaseLabelCache = new Map<string, ReadonlyMap<string, EvalSetSnapshotCaseLabel>>()

function snapshotCaseLabelCacheKey(scope: ManifestScope, snapshotId: string): string {
  return `${scope.tenantId}:${scope.organizationId}:${snapshotId}`
}

function extractManifestCaseLabels(manifest: unknown): Map<string, EvalSetSnapshotCaseLabel> {
  const labelById = new Map<string, EvalSetSnapshotCaseLabel>()
  const manifestCases =
    manifest && typeof manifest === 'object' && !Array.isArray(manifest) && Array.isArray((manifest as { cases?: unknown }).cases)
      ? (manifest as { cases: unknown[] }).cases
      : []
  for (const entry of manifestCases) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as { id?: unknown; key?: unknown; name?: unknown }
    const id = typeof record.id === 'string' && record.id ? record.id : null
    const key = typeof record.key === 'string' && record.key ? record.key : id
    if (!key) continue
    const name = typeof record.name === 'string' && record.name.trim() ? record.name : null
    labelById.set(key, { key, name })
    if (id) labelById.set(id, { key, name })
  }
  return labelById
}

export function resetEvalSetSnapshotCaseLabelCache(): void {
  snapshotCaseLabelCache.clear()
}

export function evictEvalSetSnapshotCaseLabels(
  snapshots: ReadonlyArray<{ id: string; tenantId: string; organizationId: string }>,
): void {
  for (const snapshot of snapshots) {
    snapshotCaseLabelCache.delete(snapshotCaseLabelCacheKey(snapshot, snapshot.id))
  }
}

/**
 * Loads the immutable `id/key -> { key, name }` lookup of a snapshot manifest,
 * caching the compact label map (never the full manifest body) per `(tenant, org, snapshot)`
 * so live-progress polling of `GET /eval-runs/[id]` does not re-query and re-decrypt
 * the manifest on every request.
 */
export async function loadEvalSetSnapshotCaseLabels(
  em: EntityManager,
  scope: ManifestScope,
  snapshotId: string,
): Promise<ReadonlyMap<string, EvalSetSnapshotCaseLabel>> {
  const key = snapshotCaseLabelCacheKey(scope, snapshotId)
  const cached = snapshotCaseLabelCache.get(key)
  if (cached) {
    snapshotCaseLabelCache.delete(key)
    snapshotCaseLabelCache.set(key, cached)
    return cached
  }
  const snapshot = await findOneWithDecryption(
    em,
    AgentEvalSetSnapshot,
    { id: snapshotId, ...scope },
    { fields: ['id', 'manifest'] },
    scope,
  )
  const labels = extractManifestCaseLabels(snapshot?.manifest)
  if (snapshot) {
    if (snapshotCaseLabelCache.size >= SNAPSHOT_CASE_LABELS_CACHE_MAX_ENTRIES) {
      const oldest = snapshotCaseLabelCache.keys().next()
      if (!oldest.done) snapshotCaseLabelCache.delete(oldest.value)
    }
    snapshotCaseLabelCache.set(key, labels)
  }
  return labels
}

async function verifiedSnapshotManifest(
  em: EntityManager,
  scope: ManifestScope,
  where: FilterQuery<AgentEvalSetSnapshot>,
  agentId: string,
): Promise<EvalSetManifest | null> {
  const row = await findOneWithDecryption(em, AgentEvalSetSnapshot, where, undefined, scope)
  return row ? verifiedBody(row.manifest, agentId, row.version) : null
}

/**
 * Resolves a pinned `sha256:` version to its frozen manifest: one lookup on the
 * snapshot unique index. The body is re-hashed, so a row whose content does not
 * match its version never resolves.
 */
export async function resolveManifest(
  em: EntityManager,
  scope: ManifestScope,
  agentId: string,
  version: string,
): Promise<EvalSetManifest | null> {
  return verifiedSnapshotManifest(em, scope, { ...scope, agentDefinitionId: agentId, version }, agentId)
}

/** Loads the manifest a suite run references by `eval_set_snapshot_id`. */
export async function loadSnapshotManifest(
  em: EntityManager,
  scope: ManifestScope,
  agentId: string,
  snapshotId: string,
): Promise<EvalSetManifest | null> {
  return verifiedSnapshotManifest(em, scope, { ...scope, id: snapshotId, agentDefinitionId: agentId }, agentId)
}

export type ResolvedManifestAssertion = {
  assertion: EvalSetManifestAssertion
  config: unknown
  rubric: JudgeRubric | null
  configError?: string[]
  rubricSkipReason?: typeof UNKNOWN_RUBRIC | 'invalid_config'
}

type FrozenRubricResult = { rubric: JudgeRubric | null; skipReason?: typeof UNKNOWN_RUBRIC | 'invalid_config' }

/**
 * Reads the rubric frozen into the manifest. A `rubricRef` assertion never
 * re-resolves against the live library: it uses the frozen body (with a case
 * override's tuning applied) or skips as `unknown_rubric` when nothing was
 * frozen. A case override may tune a referenced rubric but not swap the ref.
 */
function frozenRubric(assertion: EvalSetManifestAssertion, config: unknown, overridden: boolean): FrozenRubricResult {
  if (assertion.type !== 'llm_judge') return { rubric: null }
  const baseRef = readRubricRef(assertion.config)
  const effectiveRef = readRubricRef(config)
  if (baseRef) {
    if (!assertion.rubric) return { rubric: null, skipReason: UNKNOWN_RUBRIC }
    if (!overridden) return { rubric: assertion.rubric }
    if (effectiveRef !== baseRef) return { rubric: null, skipReason: 'invalid_config' }
    const tuned = applyRubricTuning(assertion.rubric, config)
    return tuned ? { rubric: tuned } : { rubric: null, skipReason: 'invalid_config' }
  }
  if (effectiveRef) return { rubric: null, skipReason: 'invalid_config' }
  if (!overridden && assertion.rubric) return { rubric: assertion.rubric }
  const rubric = normalizeJudgeRubric(config, assertion.rubric?.promptTemplate ?? assertion.title)
  return rubric ? { rubric } : { rubric: null, skipReason: 'invalid_config' }
}

export function resolveManifestCaseAssertions(
  manifest: EvalSetManifest,
  manifestCase: EvalSetManifestCase,
): ResolvedManifestAssertion[] {
  const refsById = new Map((manifestCase.assertions ?? []).map((ref) => [ref.assertionId, ref]))
  const resolved: ResolvedManifestAssertion[] = []
  for (const assertion of manifest.assertions) {
    const ref = refsById.get(assertion.id)
    if (ref?.disabled) continue
    const stored =
      assertion.config && typeof assertion.config === 'object' && !Array.isArray(assertion.config)
        ? (assertion.config as Record<string, unknown>)
        : {}
    const override = ref?.configOverride ?? null
    const config = override ? { ...stored, ...override } : stored
    if (override) {
      const parsed = parseScorerConfig(assertion.scorerKey, config)
      if (!parsed.ok) {
        resolved.push({ assertion, config, rubric: null, configError: parsed.issues })
        continue
      }
    }
    const frozen = frozenRubric(assertion, config, Boolean(override))
    resolved.push({
      assertion,
      config,
      rubric: frozen.rubric,
      ...(frozen.skipReason ? { rubricSkipReason: frozen.skipReason } : {}),
    })
  }
  return resolved
}
