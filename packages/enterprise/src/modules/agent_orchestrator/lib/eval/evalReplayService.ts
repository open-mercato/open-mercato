import { modelFixturesForCase, withCaseModelFixtures, type EvalModelFixtureOptions } from './modelFixtures'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveNativeRunTimeoutMs } from '../runtime/runTimeouts'
import {
  AgentEvalAssertion,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalResult,
  AgentEvalSuiteRun,
  AgentProposal,
  AgentRun,
  AgentSpan,
  AgentToolCall,
} from '../../data/entities'
import { parseCaseAssertionRefs, resolveEffectiveAssertions } from './assertionResolution'
import { loadRunGuardrailChecks, projectRunView } from './projectRunView'
import { runScorer } from './registry'
import { createModelJudge, runLlmJudgeForRun, type JudgeCaseLinkage, type JudgeRecordedVerdict } from './llmJudge'
import {
  EVAL_SET_CASE_MISSING,
  EVAL_SET_UNRESOLVED,
  evictEvalSetSnapshotCaseLabels,
  loadEvalSetSnapshotRef,
  loadSnapshotManifest,
  resetEvalSetSnapshotCaseLabelCache,
  resolveManifestCaseAssertions,
  type EvalSetManifest,
  type EvalSetManifestCase,
} from './manifest'
import { createEvalSetManifestCache, evalSetManifestCacheKey } from './manifestCache'
import { SKIP_REASON, type Json } from './types'
import { emitAgentOrchestratorEvent } from '../../events'
import { withRuntimeAuditWrite } from '../identity/agentWriteScope'
import {
  AGENT_INVOKE_DENIED_CODE,
  AGENT_PRINCIPAL_MISSING_CODE,
  isAgentInvokeDeniedError,
  isAgentPrincipalMissingError,
} from '../runtime/errors'
import { resolveRunAsForAgent } from '../identity/resolveRunAsForAgent'
import type { AgentInvoker } from '../runtime/persistence'
import {
  buildEvalRunToolSummary,
  EVAL_CLI_SENTINEL_OPERATOR,
  readEvalRunCallSettings,
} from './evalRunSettings'
import type { AiAgentCallSettings } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import {
  withToolReplayContext,
  type ToolReplayCall,
  type ToolReplayContext,
  type ToolReplayFixture,
  type ToolReplayHitSource,
  type ToolReplayMiss,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-adapters/tool-replay-context'
import {
  EVAL_TOOL_FIXTURE_MAX_ENTRIES,
  TOOL_FIXTURE_INVALID,
  TOOL_FIXTURE_RECORD_FAILED,
  describeToolReplayMisses,
  type EvalCaseToolOutcome,
  type EvalToolFixtureCaseRef,
  type EvalToolFixtureOptions,
  type EvalToolMode,
} from './toolFixtures'
import {
  MOCK_REQUIRED_UNUSED,
  buildEvalRunMockSummary,
  compileCaseMocks,
  createMockResolver,
  requiredUnusedMockIds,
  type EvalCaseMockUsage,
  type EvalMockResolver,
} from './toolMocks'

const logger = createLogger('agent_orchestrator').child({ component: 'eval-replay' })

/**
 * Per-case progress. Deliberately TINY: the cross-process event bridge serializes
 * the envelope into `pg_notify` and DROPS it above MAX_MESSAGE_BYTES (7 000) with
 * only a `logger.warn` — a fat payload would make the UI look frozen with no error
 * anywhere. Ids, counters, status and a short label only; never an error body,
 * tool args or case input. `tenantId`/`organizationId` are required for the bridge
 * to publish at all (`isBroadcastEvent && hasTenantScope`).
 */
const PROGRESS_LABEL_MAX = 120

async function emitCaseProgress(
  phase: 'started' | 'completed',
  caseRun: AgentEvalCaseRun,
  agentDefinitionId: string,
  scope: EvalScope,
): Promise<void> {
  try {
    await emitAgentOrchestratorEvent(
      phase === 'started'
        ? 'agent_orchestrator.eval_case_run.started'
        : 'agent_orchestrator.eval_case_run.completed',
      {
        id: caseRun.id,
        suiteRunId: caseRun.suiteRunId,
        evalCaseId: caseRun.evalCaseId,
        agentDefinitionId: agentDefinitionId.slice(0, PROGRESS_LABEL_MAX),
        trialIndex: caseRun.trialIndex,
        status: caseRun.status,
        passed: caseRun.passed ?? null,
        score: caseRun.score ?? null,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
    )
  } catch {
    // Progress is best-effort: a broadcast failure must never fail a case run.
  }
}

export type EvalScope = { tenantId: string; organizationId: string }

export type ReplayCaseOutcome = {
  caseRunId: string
  status: AgentEvalCaseRun['status']
  passed: boolean | null
  score: number | null
  /** Present only when the suite replay was given tool fixture options. */
  modelMode?: 'record' | 'replay' | 'live'
  tools?: EvalCaseToolOutcome
  /** Present only when the case declared tool mocks. */
  mocks?: EvalCaseMockUsage
}

export type EvalReplayOptions = {
  /** CLI-only tool record/replay; see `EvalToolFixtureOptions`. */
  modelFixtures?: EvalModelFixtureOptions
  toolFixtures?: EvalToolFixtureOptions
}

type AgentRuntimeLike = {
  run: (
    agentId: string,
    input: unknown,
    ctx: {
      tenantId: string
      organizationId: string
      userId: string
      onRunPersisted?: (runId: string) => void
      source?: 'runtime' | 'eval'
      runAs?: { agentUserId: string; onBehalfOfUserId?: string | null }
      invoker?: AgentInvoker
      entryPoint?: 'eval'
      callSettings?: AiAgentCallSettings
    },
  ) => Promise<unknown>
}

const manifestCache = createEvalSetManifestCache()

export function resetEvalSetManifestCache(): void {
  manifestCache.clear()
  resetEvalSetSnapshotCaseLabelCache()
}

/** Drops erased snapshots from this process's manifest cache. */
export function evictEvalSetManifests(snapshots: ReadonlyArray<{ id: string; tenantId: string; organizationId: string }>): void {
  for (const snapshot of snapshots) {
    manifestCache.delete(evalSetManifestCacheKey(snapshot, snapshot.id))
  }
  evictEvalSetSnapshotCaseLabels(snapshots)
}

type SuiteManifest = { pinned: false } | { pinned: true; manifest: EvalSetManifest | null }

/**
 * Resolves the frozen eval-set manifest a suite run was started with, through
 * its `eval_set_snapshot_id`. Keyed by tenant, organization and snapshot id: a
 * snapshot is content-addressed, so every suite run of the same manifest shares
 * one entry. Only successful resolutions are cached process-wide: a miss may be
 * a transient read a later suite run retries. Within one suite run a miss is
 * remembered in `unresolvedVersions`, so the lookup runs at most once per suite run.
 */
async function loadSuiteManifest(
  em: EntityManager,
  suiteRun: AgentEvalSuiteRun | null,
  scope: EvalScope,
  unresolvedVersions?: Set<string>,
): Promise<SuiteManifest> {
  const snapshotId = suiteRun?.evalSetSnapshotId
  if (!suiteRun) return { pinned: false }
  if (!snapshotId) {
    const summary = suiteRun.summary
    const wasFrozen = summary !== null && typeof summary === 'object' && '__evalSet' in summary
    return suiteRun.manifestHash || wasFrozen ? { pinned: true, manifest: null } : { pinned: false }
  }
  const cacheKey = evalSetManifestCacheKey(scope, snapshotId)
  const cached = manifestCache.get(cacheKey)
  if (cached) {
    const snapshot = await loadEvalSetSnapshotRef(em, scope, snapshotId)
    if (snapshot && cached.agentId === suiteRun.agentDefinitionId) return { pinned: true, manifest: cached }
    manifestCache.delete(cacheKey)
    unresolvedVersions?.add(cacheKey)
    return { pinned: true, manifest: null }
  }
  if (unresolvedVersions?.has(cacheKey)) return { pinned: true, manifest: null }
  const manifest = await loadSnapshotManifest(em, scope, suiteRun.agentDefinitionId, snapshotId)
  if (manifest) manifestCache.set(cacheKey, manifest)
  else unresolvedVersions?.add(cacheKey)
  return { pinned: true, manifest }
}

type ReplaySource =
  | { kind: 'live'; evalCase: AgentEvalCase }
  | { kind: 'manifest'; manifest: EvalSetManifest; manifestCase: EvalSetManifestCase }

type ReplayAssertion = {
  id: string
  key: string
  severity: 'gate' | 'warn'
  scorerKey: string
  config: unknown
  configError?: string[]
}

function sourceAgentId(source: ReplaySource): string {
  return source.kind === 'live' ? source.evalCase.agentDefinitionId : source.manifest.agentId
}

function sourceInput(source: ReplaySource): unknown {
  return source.kind === 'live' ? source.evalCase.input : source.manifestCase.input
}

function sourceExpected(source: ReplaySource): Json | null {
  return source.kind === 'live'
    ? ((source.evalCase.expected ?? null) as Json | null)
    : source.manifestCase.expected
}

function toolFixtureRefFor(source: ReplaySource, caseRun: AgentEvalCaseRun): EvalToolFixtureCaseRef {
  return source.kind === 'live'
    ? { agentId: source.evalCase.agentDefinitionId, caseKey: source.evalCase.id, fixturePath: null, trialIndex: caseRun.trialIndex }
    : {
        agentId: source.manifest.agentId,
        caseKey: source.manifestCase.key,
        fixturePath: source.manifestCase.fixtures?.tools ?? null,
        trialIndex: caseRun.trialIndex,
      }
}

type ToolBinding =
  | { kind: 'live' }
  | { kind: 'invalid'; message: string }
  | { kind: 'record'; context: ToolReplayContext; recorded: ToolReplayFixture[] }
  | { kind: 'replay'; context: ToolReplayContext; misses: ToolReplayMiss[]; summaryFidelity: boolean }

function replayBinding(
  fixtures: ToolReplayFixture[],
  onMiss: 'error' | 'live',
  summaryFidelity: boolean,
  resolver: EvalMockResolver | null,
  match: 'strict' | 'ordered' = 'strict',
): ToolBinding {
  const misses: ToolReplayMiss[] = []
  return {
    kind: 'replay',
    misses,
    summaryFidelity,
    context: {
      mode: 'replay',
      fixtures,
      match,
      onMiss,
      observeMiss: (miss) => {
        misses.push(miss)
        resolver?.observeUnmatched(miss, miss.resolution)
      },
      ...(resolver
        ? {
            lookup: resolver.lookup,
            observeHit: (call: ToolReplayCall, source: ToolReplayHitSource) => {
              if (source === 'fixture') resolver.observeUnmatched(call, 'fixture')
            },
          }
        : {}),
    },
  }
}

/**
 * Prepares the per-case tool record/replay binding. Every case gets its own
 * context (fresh occurrence counters, its own fixtures and miss list), so one
 * case's fixtures can never answer another case's tool calls. Misses are
 * collected through `observeMiss` because inside the AI SDK a thrown replay
 * error becomes a tool-error result for the model and never fails the run.
 *
 * A case with tool mocks is never bound `live`: its mocks answer first, a
 * recorded file (when present) answers what they do not cover, and anything
 * else is a miss (`onMiss`, `error` by default). In record mode mocked calls
 * are answered by the mocks and only the live calls are recorded.
 */
async function prepareToolBinding(
  options: EvalToolFixtureOptions | undefined,
  ref: EvalToolFixtureCaseRef,
  resolver: EvalMockResolver | null,
): Promise<ToolBinding> {
  if (!options) return resolver ? replayBinding([], 'error', false, resolver) : { kind: 'live' }
  if (options.mode === 'record') {
    const recorded: ToolReplayFixture[] = []
    return {
      kind: 'record',
      recorded,
      context: {
        mode: 'record',
        sink: (fixture) => {
          if (recorded.length <= EVAL_TOOL_FIXTURE_MAX_ENTRIES) recorded.push(fixture)
          resolver?.observeUnmatched({ ...fixture, toolCallId: fixture.toolCallId ?? null }, 'live')
        },
        ...(resolver ? { lookup: resolver.lookup } : {}),
      },
    }
  }
  const loaded = await options.store.load(ref)
  const match = options.match ?? 'strict'
  if (!loaded.ok && loaded.reason === 'not_configured') {
    return resolver ? replayBinding([], options.onMiss, false, resolver, match) : { kind: 'live' }
  }
  if (!loaded.ok && loaded.reason === 'invalid') return { kind: 'invalid', message: loaded.message }
  return replayBinding(
    loaded.ok ? loaded.fixtures : [],
    options.onMiss,
    loaded.ok && loaded.fidelity === 'summary',
    resolver,
    match,
  )
}

function suiteModelMode(modes: ReadonlyArray<string>): 'scripted' | 'mixed' | 'live' {
  if (modes.every((mode) => mode === 'replay')) return 'scripted'
  return modes.some((mode) => mode === 'replay') ? 'mixed' : 'live'
}

function toolOutcomeFor(binding: ToolBinding, unsupportedRuntime: boolean): EvalCaseToolOutcome {
  const misses = binding.kind === 'replay' ? binding.misses.length : 0
  const summaryFidelity = binding.kind === 'replay' && binding.summaryFidelity
  let mode: EvalToolMode = 'live'
  if (binding.kind === 'record' || binding.kind === 'replay') {
    if (unsupportedRuntime) mode = 'unsupported_runtime'
    else if (binding.kind === 'record') mode = 'record'
    else mode = binding.misses.some((miss) => miss.resolution === 'live') ? 'mixed' : 'replay'
  }
  return { mode, misses, summaryFidelity }
}

function judgeLinkageFor(source: ReplaySource, evalCaseRunId: string): JudgeCaseLinkage {
  if (source.kind === 'live') {
    return {
      evalCaseRunId,
      expected: source.evalCase.expected ?? null,
      assertions: parseCaseAssertionRefs(source.evalCase.assertions),
    }
  }
  return {
    evalCaseRunId,
    expected: source.manifestCase.expected,
    assertions: parseCaseAssertionRefs(source.manifestCase.assertions),
    frozenAssertions: resolveManifestCaseAssertions(source.manifest, source.manifestCase)
      .filter((entry) => entry.assertion.type === 'llm_judge')
      .map((entry) => ({
        id: entry.assertion.id,
        key: entry.assertion.key,
        severity: entry.assertion.severity,
        rubric: entry.configError ? null : entry.rubric,
        ...(!entry.configError && entry.rubricSkipReason ? { skipReason: entry.rubricSkipReason } : {}),
      })),
  }
}

async function deterministicAssertionsFor(
  em: EntityManager,
  source: ReplaySource,
  agentId: string,
  scope: EvalScope,
): Promise<ReplayAssertion[]> {
  if (source.kind === 'manifest') {
    return resolveManifestCaseAssertions(source.manifest, source.manifestCase)
      .filter((entry) => entry.assertion.type === 'deterministic')
      .map((entry) => ({
        id: entry.assertion.id,
        key: entry.assertion.key,
        severity: entry.assertion.severity,
        scorerKey: entry.assertion.scorerKey,
        config: entry.config,
        ...(entry.configError ? { configError: entry.configError } : {}),
      }))
  }
  const assertions = await em.find(AgentEvalAssertion, {
    ...scope,
    type: 'deterministic',
    deletedAt: null,
    appliesTo: { $in: [agentId, '*'] },
  })
  return resolveEffectiveAssertions(assertions, parseCaseAssertionRefs(source.evalCase.assertions)).map((entry) => ({
    id: entry.assertion.id,
    key: entry.assertion.key,
    severity: entry.assertion.severity,
    scorerKey: entry.scorerKey,
    config: entry.config,
    ...(entry.configError ? { configError: entry.configError } : {}),
  }))
}

/**
 * Executes ONE pending case run: replays the case's input through the real agent
 * runtime, then scores the resulting run.
 *
 * Replay defaults to fresh inference. Explicit model fixtures reproduce SDK
 * responses while the runtime and scorers still execute their normal checks.
 *
 * Propose-only by construction: this calls `agentRuntime.run` directly and never
 * `dispositionService.dispose`, so an `proposal` result is recorded as a
 * proposal but never executed. Those proposals are stamped `source: 'eval'` so the
 * operator caseload excludes them.
 */
export async function executeCaseRun(
  container: AwilixContainer,
  caseRunId: string,
  scope: EvalScope,
  userId: string,
  unresolvedVersions?: Set<string>,
  options: EvalReplayOptions = {},
): Promise<ReplayCaseOutcome> {
  const claimed = await claimCaseRun(container, caseRunId, scope)
  if (!claimed.ok) return claimed.outcome
  const result = await runCase(container, caseRunId, scope, userId, unresolvedVersions, options)

  // Emitted on EVERY terminal path — including the error ones — so a failing case
  // still advances the live progress UI instead of leaving it hanging. Re-read
  // rather than threaded through five exit points: one cheap query buys a single
  // emission site that cannot be forgotten when a new exit path is added.
  const em = (container.resolve('em') as EntityManager).fork()
  const finished = await em.findOne(AgentEvalCaseRun, { id: caseRunId, ...scope })
  if (finished) {
    const evalCase = await em.findOne(AgentEvalCase, { id: finished.evalCaseId, ...scope })
    const agentDefinitionId =
      evalCase?.agentDefinitionId ??
      (await em.findOne(AgentEvalSuiteRun, { id: finished.suiteRunId, ...scope }))?.agentDefinitionId ??
      ''
    await emitCaseProgress('completed', finished, agentDefinitionId, scope)
  }
  return result
}

type CaseRunClaim = { ok: true } | { ok: false; outcome: ReplayCaseOutcome }

/**
 * Atomically moves a case run `pending → running` before any inference spend. A
 * redelivered job, a second worker replica or a cancel that skipped the case makes
 * the conditional UPDATE match nothing, and this caller leaves the case alone: it
 * neither runs nor re-scores it, and emits no progress for it.
 */
async function claimCaseRun(
  container: AwilixContainer,
  caseRunId: string,
  scope: EvalScope,
): Promise<CaseRunClaim> {
  const em = (container.resolve('em') as EntityManager).fork()
  const claimed = await em.nativeUpdate(
    AgentEvalCaseRun,
    { id: caseRunId, ...scope, status: 'pending' },
    { status: 'running', updatedAt: new Date() },
  )
  if (claimed > 0) return { ok: true }
  const current = await em.findOne(
    AgentEvalCaseRun,
    { id: caseRunId, ...scope },
    { fields: ['id', 'status', 'passed', 'score'] },
  )
  if (!current) throw new Error('[internal] eval case run not found')
  return {
    ok: false,
    outcome: {
      caseRunId: current.id,
      status: current.status,
      passed: current.passed ?? null,
      score: current.score ?? null,
    },
  }
}

export const EVAL_CASE_WORKER_LOST = 'eval_case_worker_lost'
const ABANDONED_CASE_RUN_TIMEOUT_MULTIPLIER = 3

/**
 * How long a case run may stay `running` before it counts as abandoned. A run
 * past its deadline is aborted and finishes as `error`, so three run deadlines
 * (the run, its scoring and a margin) cannot be reached by a live worker.
 */
export function resolveAbandonedCaseRunLimitMs(): number {
  return ABANDONED_CASE_RUN_TIMEOUT_MULTIPLIER * resolveNativeRunTimeoutMs()
}

type CaseRunEncryption = Pick<TenantDataEncryptionService, 'encryptEntityPayload'>

/**
 * Marks the suite's case runs left `running` by a worker that died mid-case as
 * `error`, so the suite can complete with them counted. They are never reset to
 * `pending`: a re-run would charge inference and start an agent run a second
 * time. One conditional UPDATE: a worker that finishes the case concurrently
 * holds the row and commits a terminal status first, so the sweep matches nothing.
 */
export async function markAbandonedCaseRuns(
  container: AwilixContainer,
  suiteRunId: string,
  scope: EvalScope,
  now: Date = new Date(),
): Promise<number> {
  const em = (container.resolve('em') as EntityManager).fork()
  const errorMessage = `[internal] ${EVAL_CASE_WORKER_LOST}`
  const encryption = tryResolve<CaseRunEncryption>(container, 'tenantEncryptionService')
  const sealed = typeof encryption?.encryptEntityPayload === 'function'
    ? await encryption.encryptEntityPayload(
        'agent_orchestrator:agent_eval_case_run',
        { errorMessage },
        scope.tenantId,
        scope.organizationId,
      )
    : { errorMessage }
  return em.nativeUpdate(
    AgentEvalCaseRun,
    {
      suiteRunId,
      ...scope,
      status: 'running',
      updatedAt: { $lt: new Date(now.getTime() - resolveAbandonedCaseRunLimitMs()) },
    },
    { status: 'error', errorMessage: sealed.errorMessage as string, updatedAt: now },
  )
}

async function runCase(
  container: AwilixContainer,
  caseRunId: string,
  scope: EvalScope,
  userId: string,
  unresolvedVersions: Set<string> | undefined,
  options: EvalReplayOptions,
): Promise<ReplayCaseOutcome> {
  const em = (container.resolve('em') as EntityManager).fork()

  const caseRun = await em.findOne(AgentEvalCaseRun, { id: caseRunId, ...scope })
  if (!caseRun) throw new Error('[internal] eval case run not found')

  const suiteRun = await findOneWithDecryption(
    em,
    AgentEvalSuiteRun,
    { id: caseRun.suiteRunId, ...scope },
    undefined,
    scope,
  )
  const suiteManifest = await loadSuiteManifest(em, suiteRun, scope, unresolvedVersions)

  let source: ReplaySource
  if (suiteManifest.pinned) {
    if (!suiteManifest.manifest) {
      return finishCaseRun(em, caseRun, {
        status: 'error',
        errorMessage: `[internal] ${EVAL_SET_UNRESOLVED}: the frozen eval set of this suite run could not be resolved`,
      })
    }
    const manifestCase = suiteManifest.manifest.cases.find((entry) => entry.id === caseRun.evalCaseId)
    if (!manifestCase) {
      return finishCaseRun(em, caseRun, {
        status: 'error',
        errorMessage: `[internal] ${EVAL_SET_CASE_MISSING}: the case is not part of the frozen eval set`,
      })
    }
    source = { kind: 'manifest', manifest: suiteManifest.manifest, manifestCase }
  } else {
    const evalCase = await findOneWithDecryption(
      em,
      AgentEvalCase,
      { id: caseRun.evalCaseId, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    if (!evalCase) {
      return finishCaseRun(em, caseRun, { status: 'error', errorMessage: '[internal] eval case not found' })
    }
    source = { kind: 'live', evalCase }
  }
  const agentDefinitionId = sourceAgentId(source)

  const modelRef = {
    ...toolFixtureRefFor(source, caseRun),
    fixturePath: source.kind === 'manifest' ? source.manifestCase.fixtures?.model ?? null : null,
  }
  const caseModelFixtures = modelFixturesForCase(options.modelFixtures, modelRef)
  const caseModelMode = caseModelFixtures?.mode ?? (options.modelFixtures ? 'live' : undefined)
  try {
    const result = await withCaseModelFixtures(caseModelFixtures, modelRef, async () => {
      caseRun.status = 'running'
      await em.flush()
      await emitCaseProgress('started', caseRun, agentDefinitionId, scope)

      const toolRef = { ...toolFixtureRefFor(source, caseRun), ...(caseModelFixtures ? { trialScoped: true } : {}) }
      const caseMocks = source.kind === 'manifest' ? source.manifestCase.mocks ?? null : null
      const mockResolver = caseMocks ? createMockResolver(compileCaseMocks(caseMocks)) : null
      const toolBinding = await prepareToolBinding(options.toolFixtures, toolRef, mockResolver)
      if (caseModelFixtures?.mode === 'replay' && (toolBinding.kind === 'live' || toolBinding.kind === 'record' || (toolBinding.kind === 'replay' && toolBinding.context.mode === 'replay' && toolBinding.context.onMiss === 'live'))) {
        throw new Error('[internal] offline_tool_fixtures_required')
      }
      const withTools = (outcome: ReplayCaseOutcome, unsupportedRuntime = false): ReplayCaseOutcome => ({
        ...outcome,
        ...(options.toolFixtures || mockResolver ? { tools: toolOutcomeFor(toolBinding, unsupportedRuntime) } : {}),
        ...(mockResolver ? { mocks: mockResolver.usage() } : {}),
      })
      if (toolBinding.kind === 'invalid') {
        return withTools(
          await finishCaseRun(em, caseRun, {
            status: 'error',
            errorMessage: `[internal] ${TOOL_FIXTURE_INVALID}: ${toolBinding.message}`,
          }),
        )
      }

      // Capture the FIRST run id only: nested sub-agent delegations fire the same hook.
      let topLevelRunId: string | null = null
      const runtime = container.resolve('agentRuntime') as AgentRuntimeLike

      try {
        // Run as the operator who started the replay with the agent's own principal
        // bound through `runAs`, exactly as production does: writes are attributed to
        // the agent on behalf of the operator, and the tool ACL follows the agent's
        // mode (`caller` = the operator's grants, `intersect` = principal ∩ operator).
        const apiKeyMatch = /^api_key:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(userId)
        const triggerInvoker: AgentInvoker = apiKeyMatch
          ? { kind: 'api_key', apiKeyId: apiKeyMatch[1], ownerUserId: null }
          : { kind: 'user', userId }
        const resolvedRunAs = await resolveRunAsForAgent(
          container,
          {
            agentId: agentDefinitionId,
            ctx: { ...scope, userId, invoker: triggerInvoker },
          },
          { em },
        )
        // A CLI gate started without `--user` carries the `'ci'` sentinel, which is
        // no user: the run then acts as the agent's principal for itself (invoke gate
        // and tool ACL both read the principal's grants), else keeps the sentinel.
        // Any other operator, an API key included, keeps its own identity.
        const principalSelf = userId === EVAL_CLI_SENTINEL_OPERATOR ? resolvedRunAs : null
        const actingUserId = principalSelf?.agentUserId ?? userId
        const runInvoker: AgentInvoker = principalSelf
          ? { kind: 'user', userId: principalSelf.agentUserId }
          : triggerInvoker
        const runAs = principalSelf
          ? { agentPrincipalId: principalSelf.agentPrincipalId, agentUserId: principalSelf.agentUserId, onBehalfOfUserId: null }
          : resolvedRunAs
        const callSettings = readEvalRunCallSettings(suiteRun?.callSettings)
        const invoke = () => runtime.run(agentDefinitionId, sourceInput(source), {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          userId: actingUserId,
          // No principal provisioned yet (legacy/playground agents): leave `runAs`
          // unset so nothing is misattributed to an agent that has none.
          ...(runAs ? { runAs } : {}),
          ...(callSettings ? { callSettings } : {}),
          // Tags THIS run and its proposal at creation, closing the window in which a
          // replay proposal would otherwise be broadcast and rendered as operator work.
          // Nested `delegate_agent` calls inherit `source: 'eval'` via
          // `resolveActiveAgentRunContext` (in-process async run context),
          // so delegated sub-runs stay excluded from production metric rollups.
          source: 'eval',
          invoker: runInvoker,
          entryPoint: 'eval',
          onRunPersisted: (runId: string) => {
            if (!topLevelRunId) topLevelRunId = runId
          },
        })
        await (toolBinding.kind === 'live' ? invoke() : withToolReplayContext(toolBinding.context, invoke))
      } catch (error) {
        // A guardrail block, capacity refusal, timeout or invalid output fails THIS
        // case only — never the suite.
        const missMessage = toolBinding.kind === 'replay' ? describeToolReplayMisses(toolBinding.misses) : null
        return withTools(await finishCaseRun(em, caseRun, {
          status: 'error',
          agentRunId: topLevelRunId,
          errorMessage: missMessage ?? (isAgentInvokeDeniedError(error)
            ? `[internal] ${AGENT_INVOKE_DENIED_CODE}: the operator who started the suite run may not invoke this agent`
            : isAgentPrincipalMissingError(error)
              ? `[internal] ${AGENT_PRINCIPAL_MISSING_CODE}: the agent requires a provisioned principal and has none in this organization`
              : error instanceof Error
                ? error.message
                : String(error)),
        }))
      }

      if (!topLevelRunId) {
        return withTools(await finishCaseRun(em, caseRun, { status: 'error', errorMessage: '[internal] run produced no run id' }))
      }

      if (toolBinding.kind === 'replay') {
        const missMessage = describeToolReplayMisses(toolBinding.misses)
        if (missMessage) {
          return withTools(
            await finishCaseRun(em, caseRun, { status: 'error', agentRunId: topLevelRunId, errorMessage: missMessage }),
          )
        }
      }

      if (toolBinding.kind === 'record' && (caseRun.trialIndex === 0 || caseModelFixtures)) {
        try {
          await options.toolFixtures?.store.save(toolRef, toolBinding.recorded)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return withTools(
            await finishCaseRun(em, caseRun, {
              status: 'error',
              agentRunId: topLevelRunId,
              errorMessage: message.startsWith('[internal]') ? message : `[internal] ${TOOL_FIXTURE_RECORD_FAILED}: ${message}`,
            }),
          )
        }
      }

      const deterministic = await scoreCaseRun(em, caseRun, source, topLevelRunId, scope)
      if (!deterministic.ok) {
        return withTools(await finishCaseRun(em, caseRun, deterministic.result), false)
      }

      const judgeMayGate = suiteRun?.judgeMayGate ?? false
      const judgeVerdicts: JudgeRecordedVerdict[] = []
      let judgeFailedErrorName: string | null = null

      // Judge assertions run on their own async path AFTER the deterministic tier,
      // because a verdict needs a model round-trip. The suite's stored policy decides
      // whether a judge may gate: a human reads a manual run (or explicit CI opt-in),
      // so a gate-severity rubric can decide pass/fail there; default CI and online
      // ingest never let a stochastic verdict move a gate. When `judgeMayGate` is
      // false, judge failures are best-effort; when `judgeMayGate` is true, judge
      // failures fail closed so a gated run cannot silently pass on a crashed judge.
      try {
        // Fork isolates per-verdict audit flushes from `caseRun` mutations if a later judge throws.
        const judgeEm = typeof em.fork === 'function' ? em.fork() : em
        await runLlmJudgeForRun(
          judgeEm,
          scope,
          topLevelRunId,
          createModelJudge(container, scope),
          { judgeMayGate },
          {
            ...judgeLinkageFor(source, caseRun.id),
            onVerdict: (verdict) => {
              judgeVerdicts.push(verdict)
            },
          },
        )
      } catch (error) {
        // Log and report only the SHAPE of the failure, never the error object.
        // Vercel AI SDK errors carry `requestBodyValues.prompt` as an own enumerable
        // property, and that prompt embeds the decrypted agent output and expected
        // value — raw serialization would push both past the tenant encryption
        // boundary into logs/telemetry, once per failing case.
        const errorName = error instanceof Error ? error.name : 'unknown'
        logger.warn('llm_judge scoring failed during replay', {
          caseRunId: caseRun.id,
          errorName,
        })
        getTelemetryRuntime()?.reportError(new Error(errorName), {
          module: 'agent_orchestrator',
          code: 'llm_judge_scoring_failed',
          attributes: { caseRunId: caseRun.id, runId: topLevelRunId },
        })
        if (judgeMayGate) judgeFailedErrorName = errorName
      }

      const combinedVerdicts: CaseVerdictEntry[] = judgeMayGate
        ? [...deterministic.verdicts, ...judgeVerdicts.filter((verdict) => verdict.severity === 'gate')]
        : deterministic.verdicts
      const scored: CaseRunResult = judgeFailedErrorName
        ? {
            status: 'error',
            passed: false,
            score: null,
            errorMessage: `[internal] llm_judge_failed: ${judgeFailedErrorName}`,
            agentRunId: deterministic.agentRunId,
            latencyMs: deterministic.latencyMs,
            costMinor: deterministic.costMinor,
            currency: deterministic.currency,
          }
        : {
            ...computeCaseVerdict(combinedVerdicts),
            agentRunId: deterministic.agentRunId,
            latencyMs: deterministic.latencyMs,
            costMinor: deterministic.costMinor,
            currency: deterministic.currency,
          }

      // Applied AFTER combined verdicts so a passing judge can never overwrite a
      // required-mock failure back to 'passed'.
      const requiredUnused = mockResolver ? requiredUnusedMockIds(mockResolver.usage()) : []
      if (requiredUnused.length && scored.status !== 'error') {
        scored.status = 'failed'
        scored.passed = false
        scored.errorMessage = `[internal] ${MOCK_REQUIRED_UNUSED}: ${requiredUnused.join(', ')}`
      }

      return withTools(await finishCaseRun(em, caseRun, scored), false)
    })
    return caseModelMode ? { ...result, modelMode: caseModelMode } : result
  } catch (error) {
    const result = await finishCaseRun(em, caseRun, {
      status: 'error', errorMessage: error instanceof Error ? error.message : '[internal] model_fixture_failed',
    })
    return caseModelMode ? { ...result, modelMode: caseModelMode } : result
  }
}

type CaseRunResult = {
  status: AgentEvalCaseRun['status']
  agentRunId?: string | null
  passed?: boolean | null
  score?: number | null
  latencyMs?: number | null
  costMinor?: number | null
  currency?: string | null
  errorMessage?: string | null
}

type CaseVerdictEntry = {
  severity: 'gate' | 'warn'
  passed: boolean | null
  score: number | null
}

type DeterministicScoreOutcome =
  | { ok: false; result: CaseRunResult }
  | {
      ok: true
      agentRunId: string
      verdicts: CaseVerdictEntry[]
      latencyMs: number | null
      costMinor: number | null
      currency: string | null
    }

function computeCaseVerdict(
  verdicts: ReadonlyArray<CaseVerdictEntry>,
): Pick<CaseRunResult, 'status' | 'passed' | 'score'> {
  const applied = verdicts.filter((entry) => entry.passed !== null)
  const gate = applied.filter((entry) => entry.severity === 'gate')
  const scored = applied.filter((entry) => typeof entry.score === 'number')

  // Every assertion skipped is 'skipped', not 'passed'.
  const status: AgentEvalCaseRun['status'] = applied.length === 0
    ? 'skipped'
    : gate.length
      ? gate.every((entry) => entry.passed === true) ? 'passed' : 'failed'
      : applied.every((entry) => entry.passed === true) ? 'passed' : 'failed'

  return {
    status,
    passed: applied.length === 0 ? null : status === 'passed',
    score: scored.length
      ? scored.reduce((sum, entry) => sum + (entry.score as number), 0) / scored.length
      : null,
  }
}

async function scoreCaseRun(
  em: EntityManager,
  caseRun: AgentEvalCaseRun,
  source: ReplaySource,
  runId: string,
  scope: EvalScope,
): Promise<DeterministicScoreOutcome> {
  const run = await findOneWithDecryption(em, AgentRun, { id: runId, ...scope }, undefined, scope)
  if (!run) {
    return {
      ok: false,
      result: { status: 'error', agentRunId: runId, errorMessage: '[internal] run row missing' },
    }
  }

  const toolCalls = await findWithDecryption(em, AgentToolCall, { agentRunId: run.id, ...scope }, undefined, scope)
  const spans = await em.find(AgentSpan, { agentRunId: run.id, ...scope })
  // Already stamped `source: 'eval'` at creation via the run ctx — read here only
  // for the `disposition_equals` scorer.
  const proposal = await em.findOne(AgentProposal, { runId: run.id, ...scope })

  const guardrailChecks = await loadRunGuardrailChecks(em, run.id, scope)
  const runView = projectRunView({ run, toolCalls, spans, disposition: proposal?.disposition ?? null, guardrailChecks })

  // Deterministic only: judge assertions need an async model round-trip and are
  // scored immediately after this step; `runCase` combines verdicts once judging
  // finishes so `judgeMayGate` can participate in case status and score.
  const resolved = await deterministicAssertionsFor(em, source, run.agentId, scope)
  const expected = sourceExpected(source)

  const verdicts: CaseVerdictEntry[] = []

  for (const entry of resolved) {
    const verdict = entry.configError
      ? { passed: null, score: null, evidence: { reason: SKIP_REASON.invalidConfig, issues: entry.configError } as Json }
      : runScorer(entry.scorerKey, runView, expected, entry.config)

    em.persist(
      em.create(AgentEvalResult, {
        ...scope,
        agentRunId: run.id,
        evalCaseRunId: caseRun.id,
        assertionId: entry.id,
        assertionKey: entry.key,
        passed: verdict.passed,
        score: verdict.score,
        severity: entry.severity,
        evidence: verdict.evidence ?? null,
      }),
    )
    verdicts.push({ severity: entry.severity, passed: verdict.passed, score: verdict.score })
  }
  await withRuntimeAuditWrite(() => em.flush())

  return {
    ok: true,
    agentRunId: run.id,
    verdicts,
    latencyMs: run.latencyMs ?? null,
    costMinor: run.costMinor ?? null,
    currency: run.currency ?? null,
  }
}

async function finishCaseRun(
  em: EntityManager,
  caseRun: AgentEvalCaseRun,
  patch: CaseRunResult,
): Promise<ReplayCaseOutcome> {
  caseRun.status = patch.status
  caseRun.agentRunId = patch.agentRunId ?? caseRun.agentRunId ?? null
  caseRun.passed = patch.passed ?? null
  caseRun.score = patch.score ?? null
  caseRun.latencyMs = patch.latencyMs ?? null
  caseRun.costMinor = patch.costMinor ?? null
  caseRun.currency = patch.currency ?? null
  caseRun.errorMessage = patch.errorMessage ?? null
  await em.flush()
  return { caseRunId: caseRun.id, status: caseRun.status, passed: caseRun.passed ?? null, score: caseRun.score ?? null }
}

/**
 * Per-assertion outcome bucket. `passRate` is over APPLIED results only (skipped
 * excluded), which is what makes two suite runs comparable even when a different
 * number of assertions applied to each.
 */
export type AssertionBucket = {
  passed: number
  failed: number
  skipped: number
  severity: string
  /** Judge verdicts are reported against the baseline but NEVER counted as a regression. */
  judge: boolean
  passRate: number | null
}

export type SuiteAggregate = {
  caseCount: number
  errorCount: number
  passScore: number | null
  scoreVariance: number | null
  summary: Record<string, AssertionBucket>
}

export type BaselineComparison = {
  baselineSuiteRunId: string | null
  /** Gate-severity deterministic assertions that regressed. Non-empty ⇒ the caller blocks. */
  safetyRegressions: string[]
  /** Judge movement, reported for trend only — a stochastic verdict never blocks. */
  judgeDeltas: Record<string, number>
}

async function judgeAssertionIds(
  em: EntityManager,
  suiteRunId: string,
  results: ReadonlyArray<AgentEvalResult>,
  scope: EvalScope,
): Promise<Set<string>> {
  const suiteRun = await findOneWithDecryption(em, AgentEvalSuiteRun, { id: suiteRunId, ...scope }, undefined, scope)
  const suiteManifest = await loadSuiteManifest(em, suiteRun, scope)
  if (suiteManifest.pinned && suiteManifest.manifest) {
    return new Set(
      suiteManifest.manifest.assertions.filter((entry) => entry.type === 'llm_judge').map((entry) => entry.id),
    )
  }
  const assertionIds = Array.from(new Set(results.map((result) => result.assertionId)))
  const assertions = assertionIds.length
    ? await em.find(AgentEvalAssertion, { id: { $in: assertionIds }, ...scope })
    : []
  return new Set(assertions.filter((entry) => entry.type === 'llm_judge').map((entry) => entry.id))
}

/**
 * Aggregates the finished case runs of a suite. Errored case runs are excluded
 * from `passScore` and counted separately: an errored case is not a passing case,
 * and averaging it as zero would misrepresent both.
 */
export async function aggregateSuiteRun(
  em: EntityManager,
  suiteRunId: string,
  scope: EvalScope,
): Promise<SuiteAggregate> {
  const caseRuns = await em.find(AgentEvalCaseRun, { suiteRunId, ...scope })
  const errorCount = caseRuns.filter((entry) => entry.status === 'error').length

  const measurable = caseRuns.filter((entry) => entry.status === 'passed' || entry.status === 'failed')
  const passScore = measurable.length
    ? measurable.filter((entry) => entry.status === 'passed').length / measurable.length
    : null

  const scores = measurable.map((entry) => entry.score).filter((score): score is number => typeof score === 'number')
  const mean = scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null
  const scoreVariance =
    mean !== null && scores.length > 1
      ? scores.reduce((sum, score) => sum + (score - mean) ** 2, 0) / scores.length
      : null

  // `evidence` is encrypted — read through the decrypting helper.
  const results = await findWithDecryption(
    em,
    AgentEvalResult,
    { ...scope, evalCaseRunId: { $in: caseRuns.map((entry) => entry.id) } },
    undefined,
    scope,
  )
  // Judge assertions must be distinguishable in the summary: with a manual gate
  // policy a judge result can carry severity 'gate', so severity alone no longer
  // separates the deterministic tier from the stochastic one.
  const judgeIds = await judgeAssertionIds(em, suiteRunId, results, scope)

  const summary: SuiteAggregate['summary'] = {}
  for (const result of results) {
    const bucket = summary[result.assertionKey] ?? {
      passed: 0,
      failed: 0,
      skipped: 0,
      severity: result.severity,
      judge: judgeIds.has(result.assertionId),
      passRate: null,
    }
    if (result.passed === null || result.passed === undefined) bucket.skipped += 1
    else if (result.passed) bucket.passed += 1
    else bucket.failed += 1
    summary[result.assertionKey] = bucket
  }
  for (const bucket of Object.values(summary)) {
    const applied = bucket.passed + bucket.failed
    bucket.passRate = applied ? bucket.passed / applied : null
  }

  return { caseCount: caseRuns.length, errorCount, passScore, scoreVariance, summary }
}

/**
 * Runs every pending case run of a suite, sequentially. With tool fixture
 * options (CLI only) each case runs under its own record/replay binding and the
 * suite's tool mode is stored in `tool_summary` for the report. The closing write
 * touches only the run-metadata columns, never `summary`.
 */
export async function replaySuiteRun(
  container: AwilixContainer,
  suiteRunId: string,
  scope: EvalScope,
  userId: string,
  options: EvalReplayOptions = {},
): Promise<void> {
  const em = (container.resolve('em') as EntityManager).fork()
  const suiteRun = await findOneWithDecryption(em, AgentEvalSuiteRun, { id: suiteRunId, ...scope }, undefined, scope)
  if (!suiteRun) throw new Error('[internal] eval suite run not found')

  // Mark the suite in-flight before the first case: without this the row stays
  // 'queued' for its whole life and `started_at` — which both GET routes
  // serialize — is null on every run ever written.
  if (suiteRun.status === 'queued') {
    const now = new Date()
    await em.nativeUpdate(
      AgentEvalSuiteRun,
      { id: suiteRunId, ...scope, status: 'queued' },
      { status: 'running', startedAt: now, updatedAt: now },
    )
    await em.refresh(suiteRun)
  }

  const pending = await em.find(AgentEvalCaseRun, { suiteRunId, ...scope, status: 'pending' }, { orderBy: { createdAt: 'ASC' } })

  const unresolvedVersions = new Set<string>()
  const toolOutcomes: EvalCaseToolOutcome[] = []
  const mockUsages: Array<{ caseRunId: string; usage: EvalCaseMockUsage }> = []
  const modelModes: string[] = []
  for (const caseRun of pending) {
    if (suiteRun.status === 'cancelled') break
    const outcome = await executeCaseRun(container, caseRun.id, scope, userId, unresolvedVersions, options)
    if (outcome.tools) toolOutcomes.push(outcome.tools)
    if (outcome.mocks) mockUsages.push({ caseRunId: outcome.caseRunId, usage: outcome.mocks })
    if (outcome.modelMode) modelModes.push(outcome.modelMode)
    await em.refresh(suiteRun)
  }

  const toolFixtures = options.toolFixtures
  if (!toolOutcomes.length && !modelModes.length && !mockUsages.length) return
  const metadataEm = (container.resolve('em') as EntityManager).fork()
  const target = await findOneWithDecryption(metadataEm, AgentEvalSuiteRun, { id: suiteRunId, ...scope }, undefined, scope)
  if (!target) return
  if (toolOutcomes.length) {
    target.toolSummary = buildEvalRunToolSummary(
      !toolFixtures
        ? { mode: 'replay', onMiss: 'error' }
        : toolFixtures.mode === 'replay' ? { mode: 'replay', onMiss: toolFixtures.onMiss } : { mode: 'record' },
      toolOutcomes,
    )
  }
  if (mockUsages.length) target.mockSummary = buildEvalRunMockSummary(mockUsages)
  if (modelModes.length) target.modelMode = suiteModelMode(modelModes)
  await metadataEm.flush()
}

/**
 * Finds the run this one should be compared against: the most recent COMPLETED,
 * error-free, measurable suite run for the same agent, excluding this one.
 *
 * A suite run whose cases errored (`errorCount > 0`) or produced no measurable
 * score (`passScore === null`, e.g. every case errored or was skipped) has an
 * incomplete or empty assertion summary; comparing against it would mask real
 * regressions or distort pass-rate deltas.
 *
 * When the current run pins an `evalSetVersion`, the baseline must pin the same
 * one — comparing pass rates across different datasets would report dataset
 * changes as agent regressions.
 */
export async function resolveBaselineSuiteRun(
  em: EntityManager,
  suiteRun: AgentEvalSuiteRun,
  scope: EvalScope,
): Promise<AgentEvalSuiteRun | null> {
  const where: Record<string, unknown> = {
    ...scope,
    agentDefinitionId: suiteRun.agentDefinitionId,
    status: 'completed',
    errorCount: 0,
    passScore: { $ne: null },
    id: { $ne: suiteRun.id },
    createdAt: { $lt: suiteRun.createdAt },
  }
  if (suiteRun.evalSetVersion) where.evalSetVersion = suiteRun.evalSetVersion

  const previous = await findWithDecryption(
    em,
    AgentEvalSuiteRun,
    where,
    { orderBy: { createdAt: 'DESC' }, limit: 1 },
    scope,
  )
  return previous[0] ?? null
}

/**
 * Compares this run's per-assertion outcomes against the baseline.
 *
 * Two deliberately different treatments:
 *
 * - **Deterministic `gate` assertions** that got worse are SAFETY REGRESSIONS and
 *   block. Reproducible input, reproducible verdict — a drop is a real signal.
 * - **Judge assertions** always produce a reported delta; by default (when
 *   `options.judgeMayGate` is false or omitted) they remain warn-only and never
 *   block. When the suite explicitly enables `judgeMayGate: true`, a regressed
 *   `gate`-severity judge assertion is also flagged in `safetyRegressions`.
 */
export function compareToBaseline(
  current: SuiteAggregate['summary'],
  baseline: SuiteAggregate['summary'] | null,
  baselineSuiteRunId: string | null,
  options?: { judgeMayGate?: boolean },
): BaselineComparison {
  const safetyRegressions: string[] = []
  const judgeDeltas: Record<string, number> = {}
  if (!baseline) return { baselineSuiteRunId, safetyRegressions, judgeDeltas }

  const judgeMayGate = options?.judgeMayGate === true

  for (const [assertionKey, bucket] of Object.entries(current)) {
    const before = baseline[assertionKey]
    if (!before || before.passRate === null || bucket.passRate === null) continue

    if (bucket.judge) {
      const delta = bucket.passRate - before.passRate
      if (delta !== 0) judgeDeltas[assertionKey] = Number(delta.toFixed(4))
      if (judgeMayGate && bucket.severity === 'gate' && bucket.passRate < before.passRate) {
        safetyRegressions.push(assertionKey)
      }
      continue
    }
    if (bucket.severity === 'gate' && bucket.passRate < before.passRate) {
      safetyRegressions.push(assertionKey)
    }
  }

  return { baselineSuiteRunId, safetyRegressions, judgeDeltas }
}
