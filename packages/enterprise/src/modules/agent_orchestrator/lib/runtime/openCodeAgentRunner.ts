import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  generateSessionToken,
  createSessionApiKey,
  deleteSessionApiKey,
} from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { normalizeOpenCodeToolPart } from '@open-mercato/shared/lib/ai/opencode-tool-parts'
import { emitAgentOrchestratorEvent } from '../../events'
import { resolveAgentEffectiveTools, type AgentRegistryEntry } from '../sdk/defineAgent'
import { resolveAgentDefinitionHash, resolveRunAgentVersion } from '../trace/definitionHash'
import { buildAgentRunManifestInput, buildRunManifestSpan, captureManifestTraceparent } from '../trace/runManifestEntry'
import { resolveRunCapture } from '../trace/capturePolicy'
import type { RunManifestCapture } from '../trace/runManifest'
import { isNativeTraceCaptureEnabled } from './nativeTraceCapture'
import { type AgentResult, type GuardResults } from '../../data/validators'
import { GuardrailService, persistVerdict, GUARDRAIL_SET_VERSION } from '../guardrails/guardrailService'
import {
  attachRawOutputPointer,
  normalizeToolName,
  runOutputPipeline,
  type OutputPipelineResult,
} from '../guardrails/integrity/pipeline'
import { isAgentIntegrityEnforced, resolveIntegritySet } from '../guardrails/integrity/integritySets'
import type { IntegrityToolCall } from '../guardrails/integrity/types'
import {
  emitRunFailureDetected,
  emitRunReviewRequested,
  resolveInteractiveInvokerUserId,
} from '../guardrails/integrity/reviewRequestedEvent'
import { integrityOutcomeFromChecks, readCheckRuleId, type IntegrityOutcome } from '../guardrails/integrity/summary'
import { ensureRunIntegritySetSynced, storeRunRawOutput } from './integrityRunSupport'
import { AgentGuardrailBlockedError } from './errors'
import { deriveEnvelopeConfidence } from '../../data/proposalEnvelope'
import {
  type AgentRunCtx,
  buildCommandContext,
  buildRunInvocationStamp,
  withRunAuditCorrelation,
  createRun,
  completeRun,
  failRun,
  createProposal,
  shapeResult,
  type RunIntegrityStamp,
} from './persistence'
import { deriveRunConfidence } from './runConfidence'
import type { AgentRunSessionStore } from './agentRunSessionStore'
import type { AgentWorkspaceLease, AgentWorkspaceManager } from './agentWorkspaceManager'
import { collectArtifacts } from './artifactCollector'
import { extractFileInput } from './fileInput'
import { stageAttachments, type StagedInput } from './attachmentStager'
import { isAttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { withAuditedCommand } from '../identity/agentWriteScope'
import type { IngestTraceCommandInput } from '../../commands/trace'
import { withTraceIngestAuthority } from '../trace/ingestAuthority'
import type { IngestTraceResult } from '../trace/traceIngestionService'
import type { TraceLlmRequestIngest, TraceSpanIngest } from '../../data/validators'
import {
  buildOpenCodeMessageSpans,
  buildReconstructedRequest,
  createOpenCodeMessageCollector,
  mergeMessageAndToolSpans,
  resolveObservedModel,
  type OpenCodeAssistantMessage,
  type OpenCodeMessageCollector,
} from './openCodeMessageTrace'
import {
  TOOL_OBSERVATION_SPAN_NAME,
  foldToolObservationsIntoToolSpans,
  mergeToolObservationKnowledge,
  parseToolObservationRecord,
  type ToolObservationRecord,
} from '../trace/toolObservation'
import { AgentSpan } from '../../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('agent_orchestrator').child({ component: 'opencode-agent-runner' })

/**
 * One MCP tool invocation observed on the OpenCode SSE stream during a run.
 * Correlated by the part id so a `tool_result` part can be matched back to its
 * originating `tool_use`.
 */
type CapturedToolCall = {
  id: string
  toolName: string
  args?: unknown
  result?: unknown
  status: 'ok' | 'error'
  startedAt: string
  endedAt?: string
  messageId?: string
}

/**
 * A meaningful state change for a single tool call, surfaced live so the run can
 * emit a progress event. Only the first open (`started`) and the terminal
 * `finished` are reported — intermediate arg-refinement ticks are swallowed so
 * the progress feed stays one-line-per-call and never floods the event bus.
 */
type CapturedTransition = {
  callId: string
  toolName: string
  phase: 'started' | 'finished'
  status: 'ok' | 'error'
  input?: unknown
}

/**
 * Minimal surface the runner needs from the OpenCode client. Declared locally so
 * tests can pass a fake (scripting `createSession` / `sendMessage` / the SSE
 * stream) without a live OpenCode container, and so `@open-mercato/core` does not
 * depend on the full `OpenCodeClient` class shape beyond what it uses.
 */
export type OpenCodeRunnerClient = {
  createSession(): Promise<{ id: string }>
  sendMessage(
    sessionId: string,
    message: string,
    options?: { agent?: string; timeoutMs?: number },
  ): Promise<unknown>
  subscribeToEvents(
    onEvent: (event: { type: string; properties: Record<string, unknown> }) => void,
    onError?: (error: Error) => void,
  ): () => void
}

export type OpenCodeAgentRunnerDeps = {
  container: AwilixContainer
  commandBus: CommandBus
  openCodeClient: OpenCodeRunnerClient
}

export class OpenCodeRunFailedError extends Error {
  readonly code = 'opencode_run_failed'
  constructor(agentId: string, detail: string) {
    super(`[internal] OpenCode agent "${agentId}" run failed: ${detail}`)
    this.name = 'OpenCodeRunFailedError'
  }
}

const SESSION_TTL_MINUTES = 120
/** Time to wait after the session goes idle without a captured outcome before nudging. */
const IDLE_GRACE_MS = 500
/** How often to poll the shared store for the captured outcome (cross-process). */
const OUTCOME_POLL_MS = 750

/**
 * Wall-clock backstop for a single OpenCode run. Completion is normally signalled
 * by the captured outcome or an SSE busy→idle transition, but a wedged container
 * or a silently-dropped stream can leave both pending forever — which would pin
 * the run and defer the per-run session token's revocation to its 120m TTL. This
 * deadline guarantees the run always terminates and reaches the `finally` cleanup.
 * Override with `OM_OPENCODE_RUN_TIMEOUT_MS` (ms); defaults to 5 minutes. A caller
 * may also pass a per-run override (`ctx.runTimeoutMs`) which wins when valid —
 * delegated sub-agent runs use this to bound a hung sub-agent well below the
 * top-level budget.
 */
const DEFAULT_RUN_TIMEOUT_MS = 5 * 60_000
function resolveRunTimeoutMs(overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) return overrideMs
  const raw = Number.parseInt(process.env.OM_OPENCODE_RUN_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RUN_TIMEOUT_MS
}

/**
 * Runs a file-defined (OpenCode) agent end-to-end and returns the SAME typed
 * `AgentResult` the in-process path returns, persisting the identical
 * AgentRun/AgentProposal tail via the shared `persistence` helpers.
 *
 * Flow (contract C7):
 *  1. Create the AgentRun (`agent_orchestrator.runs.create`).
 *  2. Resolve caller ACL and mint a per-run session token scoped to the caller
 *     (NEVER static/superadmin), TTL 120m.
 *  3. Register the run-correlation entry keyed by that token, open an OpenCode
 *     session, and send the input with `agent: openCodeAgentName`, prepending
 *     the `[Session Authorization …]` instruction so MCP tool calls authenticate.
 *  4. Consume the SSE stream; complete on EITHER the correlation deferred
 *     (`submit_outcome` captured the outcome) OR `session.status: idle`. Never
 *     `Promise.race` against the HTTP send.
 *  5. Idle without a captured outcome → ONE corrective nudge, wait again; still
 *     nothing → fail the run and throw.
 *  6. Re-validate the captured outcome (defense in depth), shape the result,
 *     complete the run (+ create the proposal for proposal), dispose the
 *     correlation entry, and best-effort revoke the session token.
 */
export class OpenCodeAgentRunner {
  private readonly container: AwilixContainer
  private readonly commandBus: CommandBus
  private readonly client: OpenCodeRunnerClient

  constructor(deps: OpenCodeAgentRunnerDeps) {
    this.container = deps.container
    this.commandBus = deps.commandBus
    this.client = deps.openCodeClient
  }

  async run(entry: AgentRegistryEntry, input: unknown, ctx: AgentRunCtx): Promise<AgentResult> {
    const agentId = entry.id
    const openCodeAgentName = agentId.replace(/[^a-z0-9_-]/gi, '_')
    const baseCommandCtx = buildCommandContext(this.container, ctx)

    // File plane (#12): strip the reserved `__files` envelope BEFORE persisting the
    // run input, so the stored/prompted input stays clean business data and the
    // attachment refs are staged separately.
    const { input: businessInput, files: fileEnvelope } = extractFileInput(input)

    // Open the OpenCode session BEFORE creating the run so its id can be stamped
    // as `externalRunId`. Trace ingestion correlates on `(runtime, externalRunId)`,
    // so stamping the session id at creation lets a later trace POST upsert THIS
    // row instead of creating a duplicate.
    const session = await this.client.createSession()
    const traceCaptureEnabled = isNativeTraceCaptureEnabled()
    const traceparent = traceCaptureEnabled ? captureManifestTraceparent() : null
    const runCapture = traceCaptureEnabled
      ? await resolveRunCapture(this.container, { tenantId: ctx.tenantId, agentId, runSource: ctx.source })
      : null
    const messageCollector = runCapture && runCapture.level !== 'off' ? createOpenCodeMessageCollector() : null

    const definitionHash = resolveAgentDefinitionHash(entry)
    const auditAgent = { agentId, agentVersion: resolveRunAgentVersion({ definitionHash }) }
    const runId = await createRun(this.commandBus, baseCommandCtx, {
      source: ctx.source,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      agentId,
      input: businessInput,
      parentRunId: ctx.parentRunId ?? null,
      runtime: 'opencode',
      externalRunId: session.id,
      model: entry.defaultModel ?? null,
      workflowInstanceId: ctx.workflowInstanceId ?? null,
      stepId: ctx.stepId ?? null,
      invocationId: ctx.invocationId ?? null,
      agentType: entry.agentType ?? null,
      definitionHash,
      invocation: buildRunInvocationStamp(ctx),
      captureLevel: runCapture?.level ?? null,
    })
    const commandCtx = withRunAuditCorrelation(baseCommandCtx, ctx, runId, auditAgent)

    if (ctx.onRunPersisted) {
      try {
        ctx.onRunPersisted(runId)
      } catch (err) {
        logger.warn('onRunPersisted hook failed', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Mint a fresh per-run session token scoped to the caller (their roles,
    // tenant, org) — never static, never superadmin. The MCP HTTP server
    // resolves this token's ACL on every tool call, so a tool the caller lacks
    // features for is unreachable regardless of the prompt (propose-only gate 2).
    // The token's effective ACL is its caller roles (resolved server-side by the
    // MCP server on every tool call) — we do NOT pre-resolve/attach features here,
    // and superadmin is excluded by passing only the caller's own roles below.
    const em = this.container.resolve<EntityManager>('em')
    const userRoleIds = await this.getUserRoleIds(em, ctx.userId, ctx.tenantId)
    const sessionToken = generateSessionToken()
    const sessionKey = await createSessionApiKey(em, {
      sessionToken,
      userId: ctx.userId,
      userRoles: userRoleIds,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      ttlMinutes: SESSION_TTL_MINUTES,
    }, {
      encryptionService: tryResolve<TenantDataEncryptionService>(this.container, 'tenantEncryptionService'),
    })

    // Correlation key = the per-run session token. The MCP server exposes it as
    // `ctx.sessionId` to the submit_outcome handler. The store is SHARED (DB) so
    // the separate mcp:serve-http process can resolve the active agent + write
    // the outcome this runner polls for.
    const store = this.container.resolve('agentRunSessionStore') as AgentRunSessionStore
    await store.open({
      sessionToken,
      agentId,
      runId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })

    // Tool/skill calls observed on the SSE stream during this run. Collected here
    // so the OpenCode path records spans/tool-calls (#3628) — without this the
    // trace tables stay empty for OpenCode runs since the runner only captured
    // the final outcome.
    const capturedToolCalls: CapturedToolCall[] = []

    // Live progress: broadcast a clientBroadcast event on each tool call's open
    // and finish so a UI trigger can show step-by-step progress while this
    // synchronous run is in flight. Best-effort — a progress emit failure must
    // never affect the run. Correlated on the org (DOM Event Bridge scope) and
    // the run/agent id so a widget can attribute steps without knowing the runId
    // in advance (the first event delivers it).
    let progressSeq = 0
    const emitProgress = (transition: CapturedTransition): void => {
      const sequence = progressSeq++
      void emitAgentOrchestratorEvent('agent_orchestrator.run.progress', {
        id: runId,
        runId,
        agentId,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        sequence,
        callId: transition.callId,
        tool: friendlyToolName(transition.toolName),
        phase: transition.phase,
        status: transition.status,
        label: deriveProgressLabel(transition.input),
      }).catch((err) => {
        logger.warn('run.progress emit failed', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }

    // File plane (#12): gate on the agent opt-in AND the global kill-switch, same
    // as the frontmatter render — otherwise the agent has no write permission and
    // there is nothing to capture. Acquiring a workspace leases the shared OpenCode
    // container (serialized by OM_OPENCODE_POOL_SIZE); a failure degrades to a
    // normal (no-file) run rather than failing it.
    const filesEnabled =
      !!entry.files?.enabled &&
      (entry.files.outputs ?? true) &&
      parseBooleanWithDefault(process.env.OM_OPENCODE_FILES_ENABLED, false)
    let workspace: AgentWorkspaceLease | null = null
    // Hoisted so the `finally` can time a run that ended in an error too: a
    // failed run used to reach the trace ingest only through the success path,
    // leaving the debugger with no duration, no spans and no tool calls — the
    // exact evidence needed to see WHERE it broke.
    let startedAtMs: number | null = null
    let integrityRawOutputKey: string | null = null
    let reconstructedRequest: TraceLlmRequestIngest | null = null

    try {
      if (filesEnabled) {
        try {
          const workspaceManager = this.container.resolve<AgentWorkspaceManager>('agentWorkspaceManager')
          workspace = await workspaceManager.acquire({ tenantId: ctx.tenantId })
        } catch (err) {
          logger.warn('failed to acquire agent workspace; continuing without file plane', {
            agentId,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      // Phase 2: stage attachment inputs into the sandbox `in/` dir. A staging
      // failure (e.g. a wrong-tenant / missing attachment) FAILS the run — the
      // agent must not run un-grounded on a file it could not read.
      let stagedInputs: StagedInput[] = []
      if (workspace && fileEnvelope && (entry.files?.inputs ?? true)) {
        try {
          const stagerEm = this.container.resolve<EntityManager>('em').fork()
          stagedInputs = await stageAttachments({
            container: this.container,
            em: stagerEm,
            files: fileEnvelope,
            inDir: workspace.inDir,
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId,
            userId: ctx.userId,
          })
        } catch (err) {
          if (isAttachmentStorageConfigurationError(err)) {
            await failRun(this.commandBus, commandCtx, { runId, errorMessage: `${err.code}: ${err.reason}` })
            throw err
          }
          logger.warn('attachment staging failed', { agentId, runId, error: err instanceof Error ? err.message : String(err) })
          const detail = 'attachment input unavailable'
          await failRun(this.commandBus, commandCtx, { runId, errorMessage: `attachment staging failed: ${detail}` })
          try {
            getTelemetryRuntime()?.reportError(err, {
              module: 'agent_orchestrator', code: 'agent_orchestrator.attachment_staging_failed',
              attributes: { agentId, runId },
            })
          } catch {
            logger.warn('attachment staging error reporting failed', { agentId, runId })
          }
          throw new OpenCodeRunFailedError(agentId, `attachment staging failed: ${detail}`)
        }
      }

      const message = this.buildMessage(sessionToken, businessInput, workspace, stagedInputs)
      if (runCapture?.level === 'full') {
        reconstructedRequest = buildReconstructedRequest({ system: entry.instructions, message })
      }

      startedAtMs = Date.now()
      const capturedOutcome = await this.driveSession({
        sessionId: session.id,
        message,
        openCodeAgentName,
        sessionToken,
        store,
        toolCallSink: capturedToolCalls,
        onProgress: emitProgress,
        messageSink: messageCollector,
        runTimeoutMs: resolveRunTimeoutMs(ctx.runTimeoutMs),
      })

      if (capturedOutcome === NO_OUTCOME) {
        await failRun(this.commandBus, commandCtx, {
          runId,
          errorMessage: 'agent finished without calling submit_outcome',
        })
        throw new OpenCodeRunFailedError(agentId, 'no outcome submitted')
      }

      const integrity = entry.integrity?.length
        ? await this.runIntegrityPipeline({
            entry,
            ctx,
            commandCtx,
            runId,
            businessInput,
            capturedOutcome,
            capturedToolCalls,
            sessionKeyId: sessionKey.keyId,
          })
        : null
      integrityRawOutputKey = integrity?.rawOutputKey ?? null
      const integrityStamp: RunIntegrityStamp = integrity
        ? { integrityOutcome: integrity.integrityOutcome, rawOutputKey: integrity.rawOutputKey }
        : {}
      const outputGuardResults =
        integrity?.guardResults ?? (await this.runOutputGuardrails({ entry, ctx, commandCtx, runId, capturedOutcome }))

      // Defense in depth: re-validate the captured outcome against the schema
      // even though submit_outcome already validated it server-side.
      const parsed = entry.schema.safeParse(integrity ? integrity.finalOutput : capturedOutcome)
      if (!parsed.success) {
        const detail = parsed.error.message
        await failRun(this.commandBus, commandCtx, { runId, errorMessage: detail, ...integrityStamp })
        throw new OpenCodeRunFailedError(agentId, `outcome failed re-validation: ${detail}`)
      }

      let result: AgentResult
      try {
        result = shapeResult(entry.resultKind, parsed.data, agentId)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        await failRun(this.commandBus, commandCtx, { runId, errorMessage: detail, ...integrityStamp })
        throw new OpenCodeRunFailedError(agentId, detail)
      }

      await completeRun(this.commandBus, commandCtx, {
        runId,
        output: result,
        resultKind: entry.resultKind,
        confidence: deriveRunConfidence(result),
        ...integrityStamp,
      })

      if (result.kind === 'proposal') {
        await createProposal(this.commandBus, commandCtx, {
          source: ctx.source,
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          agentId,
          runId,
          payload: result.proposal,
          confidence: deriveEnvelopeConfidence(result.proposal),
          workflowInstanceId: ctx.workflowInstanceId ?? null,
          stepId: ctx.stepId ?? null,
          guardResults: outputGuardResults,
        })
      }

      if (integrity) {
        const runEventBase = {
          agentRunId: runId,
          agentId,
          workflowInstanceId: ctx.workflowInstanceId ?? null,
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          invokedByUserId: resolveInteractiveInvokerUserId(ctx),
        }
        await emitRunReviewRequested({ ...runEventBase, reviewRequest: integrity.reviewRequest })
        await emitRunFailureDetected({ ...runEventBase, failureReport: integrity.failureReport })
      }

      // File plane (#12): scan the sandbox `out/` and capture agent-authored files
      // as encrypted AgentRunArtifacts — BEFORE the `finally` wipes the sandbox.
      // Filesystem-authoritative + fail-closed; best-effort so a capture failure
      // never fails an otherwise-successful run (the JSON outcome still stands).
      if (workspace) {
        try {
          await collectArtifacts({
            commandBus: this.commandBus,
            commandCtx,
            outDir: workspace.outDir,
            runId,
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId,
          })
        } catch (err) {
          logger.warn('artifact capture threw', {
            agentId,
            runId,
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId,
            error: err instanceof Error ? err.message : String(err),
          })
          getTelemetryRuntime()?.reportError(err, {
            module: 'agent_orchestrator',
            code: 'artifact_capture_failed',
            attributes: { runId, agentId },
          })
        }
      }

      return result
    } finally {
      // Persist the telemetry on EVERY exit path — success, a `failRun` throw, or
      // an unexpected one. Whatever the session produced before it broke is the
      // debugging material, and it is already in `capturedToolCalls`; skipping the
      // ingest on failure discarded it. Best-effort by contract (see the method),
      // so this can never turn a completed run into a failed one.
      if (startedAtMs != null) {
        const endedAtMs = Date.now()
        const observedMessages = messageCollector?.assistantMessages() ?? []
        const toolObservations = await this.loadToolObservations(runId, ctx.tenantId, ctx.organizationId)
        const manifestSpan = traceCaptureEnabled
          ? this.buildManifestSpan(
              runId,
              entry,
              ctx,
              traceparent,
              startedAtMs,
              runCapture,
              integrityRawOutputKey,
              observedMessages,
              toolObservations,
            )
          : null
        await this.ingestSessionTrace(commandCtx, {
          runId,
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          agentId,
          externalRunId: session.id,
          toolCalls: capturedToolCalls,
          startedAtMs,
          endedAtMs,
          latencyMs: Math.max(0, Math.round(endedAtMs - startedAtMs)),
          manifestSpan,
          messages: observedMessages,
          reconstructedRequest,
          includeResponses: runCapture?.level === 'full',
          toolObservations,
        })
      }

      // Wipe + release the sandbox lease first (frees the pooled container slot),
      // then remove the shared correlation row and best-effort revoke the per-run
      // token so it cannot be reused after the run.
      if (workspace) {
        try {
          await workspace.release()
        } catch (err) {
          logger.warn('failed to release agent workspace', {
            agentId,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      try {
        await store.dispose(sessionToken)
      } catch (err) {
        logger.warn('failed to dispose OpenCode run session row', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      try {
        await deleteSessionApiKey(em, sessionToken)
      } catch (err) {
        logger.warn('failed to revoke OpenCode run session token', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  /**
   * Runs the agent's base output guardrails (schema + `tool_scope`) on the
   * submitted outcome of an agent WITHOUT `integrity` rules, persisting one
   * `AgentGuardrailCheck` row per check like the native runner does for its final
   * output. `attemptedTools` stays empty for the same reason as in
   * `runIntegrityPipeline`; grounding is not evaluated because an OpenCode run
   * surfaces no citable sources. A schema block keeps the pre-existing
   * re-validation failure (`OpenCodeRunFailedError`).
   */
  private async runOutputGuardrails(args: {
    entry: AgentRegistryEntry
    ctx: AgentRunCtx
    commandCtx: ReturnType<typeof buildCommandContext>
    runId: string
    capturedOutcome: unknown
  }): Promise<GuardResults> {
    const { entry, ctx, commandCtx, runId } = args
    let verdict: Awaited<ReturnType<GuardrailService['checkOutput']>>
    let guardResults: GuardResults
    try {
      verdict = await new GuardrailService(this.container).checkOutput({
        capability: entry.id,
        schema: entry.schema,
        output: args.capturedOutcome,
        allowedTools: resolveAgentEffectiveTools(entry),
        attemptedTools: [],
      })
      const guardEm = this.container.resolve<EntityManager>('em').fork()
      guardResults = await persistVerdict(
        { em: guardEm },
        { tenantId: ctx.tenantId, organizationId: ctx.organizationId, agentRunId: runId },
        { verdict, capability: entry.id, phase: 'output', proposalId: null },
      )
    } catch (err) {
      await failRun(this.commandBus, commandCtx, {
        runId,
        errorMessage: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
    if (verdict.result === 'block') {
      const parsed = entry.schema.safeParse(args.capturedOutcome)
      const detail = parsed.success ? 'guardrail block' : parsed.error.message
      await failRun(this.commandBus, commandCtx, { runId, errorMessage: detail })
      const blocked = verdict.blockedReason
      if (!blocked || blocked.kind === 'schema') {
        throw new OpenCodeRunFailedError(entry.id, `outcome failed re-validation: ${detail}`)
      }
      throw new AgentGuardrailBlockedError(entry.id, detail, {
        phase: blocked.phase,
        kind: blocked.kind,
        guardrailSetVersion: GUARDRAIL_SET_VERSION,
      })
    }
    return guardResults
  }

  /**
   * Runs the output integrity pipeline (spec `2026-10-21-output-integrity-guardrails`
   * → Phase 5) on the submitted outcome of an agent whose registry entry declares
   * `integrity` rules: persists the verdict, offloads the raw outcome when a rule
   * repaired it, and fails the run with a typed guardrail block. `attemptedTools`
   * stays empty: the session also records OpenCode built-in tools, which are not
   * registry tools and would trip a false `tool_scope` block; the MCP session
   * token already gates every Open Mercato tool call by the caller's ACL.
   */
  private async runIntegrityPipeline(args: {
    entry: AgentRegistryEntry
    ctx: AgentRunCtx
    commandCtx: ReturnType<typeof buildCommandContext>
    runId: string
    businessInput: unknown
    capturedOutcome: unknown
    capturedToolCalls: readonly CapturedToolCall[]
    sessionKeyId: string
  }): Promise<{
    finalOutput: unknown
    guardResults: GuardResults
    rawOutputKey: string | null
    integrityOutcome: IntegrityOutcome | null
    reviewRequest: OutputPipelineResult['reviewRequest']
    failureReport: OutputPipelineResult['failureReport']
  }> {
    const { entry, ctx, commandCtx, runId } = args
    const agentId = entry.id
    const integritySet = resolveIntegritySet(entry)
    if (integritySet) await ensureRunIntegritySetSynced(this.container, ctx, entry)
    const allowedTools = resolveAgentEffectiveTools(entry)

    let outcome: OutputPipelineResult
    try {
      outcome = await runOutputPipeline({
        entry,
        rawObject: args.capturedOutcome,
        input: args.businessInput,
        toolCalls: toIntegrityToolCalls(args.capturedToolCalls, collectKnownToolIds(entry, allowedTools)),
        guardrailService: new GuardrailService(this.container),
        capability: agentId,
        allowedTools,
        attemptedTools: [],
        guardrailSetVersion: integritySet?.version ?? GUARDRAIL_SET_VERSION,
        scope: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          principal: { userId: ctx.userId || null, apiKeyId: args.sessionKeyId },
        },
        container: this.container,
        shadow: !isAgentIntegrityEnforced(),
      })
    } catch (err) {
      await failRun(this.commandBus, commandCtx, {
        runId,
        errorMessage: err instanceof Error ? err.message : String(err),
      })
      throw err
    }

    const rawOutputPointer = outcome.changed
      ? await storeRunRawOutput(this.container, ctx, runId, outcome.rawOutput)
      : null
    const verdict = rawOutputPointer
      ? attachRawOutputPointer(outcome.verdict, outcome.changedCheckIndexes, rawOutputPointer)
      : outcome.verdict
    const guardEm = this.container.resolve<EntityManager>('em').fork()
    const guardScope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId, agentRunId: runId }
    const guardResults = await persistVerdict({ em: guardEm }, guardScope, {
      verdict,
      capability: agentId,
      phase: 'output',
      proposalId: null,
    })

    const rawOutputKey = rawOutputPointer?.key ?? null
    const integrityOutcome = integrityOutcomeFromChecks(verdict.checks)
    if (verdict.result === 'block') {
      const blocked = verdict.blockedReason
      const parsed = entry.schema.safeParse(outcome.finalOutput)
      const detail = parsed.success ? 'guardrail block' : parsed.error.message
      await failRun(this.commandBus, commandCtx, { runId, errorMessage: detail, integrityOutcome, rawOutputKey })
      if (!blocked) throw new OpenCodeRunFailedError(agentId, `outcome failed re-validation: ${detail}`)
      const blockingCheck = verdict.checks.find((check) => check.result === 'block')
      throw new AgentGuardrailBlockedError(agentId, detail, {
        phase: blocked.phase,
        kind: blocked.kind,
        guardrailSetVersion: blockingCheck?.guardrailSetVersion ?? GUARDRAIL_SET_VERSION,
        ruleId: readCheckRuleId(blockingCheck?.evidence),
      })
    }

    return {
      finalOutput: outcome.finalOutput,
      guardResults,
      rawOutputKey,
      integrityOutcome,
      reviewRequest: outcome.reviewRequest,
      failureReport: outcome.failureReport,
    }
  }

  private buildManifestSpan(
    runId: string,
    entry: AgentRegistryEntry,
    ctx: AgentRunCtx,
    traceparent: string | null,
    startedAtMs: number,
    capture: RunManifestCapture | null,
    integrityRawOutputKey: string | null,
    observedMessages: readonly OpenCodeAssistantMessage[] = [],
    toolObservations: readonly ToolObservationRecord[] = [],
  ): TraceSpanIngest | null {
    try {
      const manifest = buildAgentRunManifestInput({
        entry,
        ctx,
        runtime: 'opencode',
        traceparent,
        capture,
        integrityRawOutputKey,
        observation: toolObservations.length > 0 ? mergeToolObservationKnowledge(toolObservations) : null,
      })
      const observedModel = resolveObservedModel(observedMessages)
      if (observedModel?.modelResolved) manifest.modelResolved = observedModel.modelResolved
      if (observedModel?.provider) manifest.provider = observedModel.provider
      return buildRunManifestSpan({
        runId,
        manifest,
        sequence: 0,
        recordedAtMs: startedAtMs,
      })
    } catch (err) {
      logger.warn('failed to build OpenCode run manifest', {
        agentId: entry.id,
        error: err instanceof Error ? err.message : String(err),
      })
      getTelemetryRuntime()?.reportError(err, {
        module: 'agent_orchestrator',
        code: 'run_manifest_build_failed',
        attributes: { runId, agentId: entry.id },
      })
      return null
    }
  }

  /**
   * Persist the tool/skill calls observed during the run as trace spans + tool
   * calls, correlating on `(runtime='opencode', externalRunId=session.id)` so the
   * upsert lands on the run row this runner already created (it appends spans
   * without clobbering the run's status/output). Goes through the audited
   * `trace.ingest` command — the same path the HMAC webhook uses — so inline
   * deterministic eval assertions (and LLM-judge sampling) run for OpenCode runs
   * exactly like for externally-ingested ones. Best-effort: a trace-ingest
   * failure must never fail an otherwise-successful run.
   */
  private async ingestSessionTrace(
    commandCtx: ReturnType<typeof buildCommandContext>,
    args: {
      runId: string
      tenantId: string
      organizationId: string
      agentId: string
      externalRunId: string
      toolCalls: CapturedToolCall[]
      startedAtMs?: number | null
      endedAtMs?: number | null
      latencyMs?: number | null
      manifestSpan?: TraceSpanIngest | null
      messages?: readonly OpenCodeAssistantMessage[]
      reconstructedRequest?: TraceLlmRequestIngest | null
      includeResponses?: boolean
      toolObservations?: readonly ToolObservationRecord[]
    },
  ): Promise<void> {
    if (args.toolCalls.length === 0 && args.latencyMs == null) return
    try {
      const capturedToolSpans: TraceSpanIngest[] = args.toolCalls.map((toolCall, index) => ({
        externalSpanId: `${toolCall.id}-${index}`,
        sequence: index,
        name: toolCall.toolName,
        kind: 'tool',
        startedAt: toolCall.startedAt,
        endedAt: toolCall.endedAt ?? null,
        status: toolCall.status,
        toolCalls: [
          {
            toolName: toolCall.toolName,
            requestSummary: toolCall.args,
            responseSummary: toolCall.result,
            status: toolCall.status,
          },
        ],
      }))
      const toolSpans = foldToolObservationsIntoToolSpans(capturedToolSpans, args.toolObservations ?? [])
      const messageSpans = buildOpenCodeMessageSpans({
        externalRunId: args.externalRunId,
        messages: args.messages ?? [],
        request: args.reconstructedRequest ?? null,
        includeResponses: args.includeResponses ?? false,
      })
      const spans =
        messageSpans.length > 0
          ? mergeMessageAndToolSpans(
              messageSpans,
              toolSpans.map((span, index) => ({ span, messageId: args.toolCalls[index].messageId ?? null })),
              args.externalRunId,
            )
          : toolSpans
      // A run that called no tool still has to leave a trace. Spans here are
      // derived 1:1 from tool calls, so a pure reasoning run produced NONE — and
      // a run with no span is unauditable, which `dispositionService` reads as
      // `trace_incomplete` and holds for a human. That made auto-approval
      // unreachable for every toolless OpenCode agent, no matter its confidence.
      // One synthetic span covering the session is the same answer
      // `buildNativeTracePayload` already gives a toolless native run.
      if (spans.length === 0 && args.startedAtMs != null) {
        const endedAtMs = args.endedAtMs ?? args.startedAtMs
        spans.push({
          externalSpanId: `${args.externalRunId}:0`,
          sequence: 0,
          name: 'llm',
          kind: 'llm',
          startedAt: new Date(args.startedAtMs).toISOString(),
          endedAt: new Date(endedAtMs).toISOString(),
          durationMs: Math.max(0, Math.round(endedAtMs - args.startedAtMs)),
          status: 'ok',
        })
      }
      if (args.manifestSpan) spans.push({ ...args.manifestSpan, sequence: spans.length })
      await withAuditedCommand(() =>
        this.commandBus.execute<IngestTraceCommandInput, IngestTraceResult>(
          'agent_orchestrator.trace.ingest',
          {
            input: {
              tenantId: args.tenantId,
              organizationId: args.organizationId,
              payload: {
                runtime: 'opencode',
                externalRunId: args.externalRunId,
                agentId: args.agentId,
                spans,
                ...(args.latencyMs != null ? { latencyMs: args.latencyMs } : {}),
              },
            },
            ctx: withTraceIngestAuthority(commandCtx, {
              source: 'opencode', runId: args.runId, tenantId: args.tenantId, organizationId: args.organizationId,
            }),
          },
        ),
      )
    } catch (err) {
      logger.warn('failed to ingest OpenCode trace', {
        agentId: args.agentId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * Reads the `tool.observation` spans the MCP process wrote for this run
   * (knowledge/retrieval reported by tools) so the ingest can fold them into the
   * manifest and the matching tool spans. Best-effort: any failure yields none.
   */
  private async loadToolObservations(
    runId: string,
    tenantId: string,
    organizationId: string,
  ): Promise<ToolObservationRecord[]> {
    try {
      const em = (this.container.resolve('em') as EntityManager).fork()
      const spans = await findWithDecryption(
        em,
        AgentSpan,
        { agentRunId: runId, tenantId, organizationId, name: TOOL_OBSERVATION_SPAN_NAME },
        { orderBy: { startedAt: 'asc' } },
        { tenantId, organizationId },
      )
      const spanList = Array.isArray(spans) ? spans : []
      return spanList
        .map((span) => parseToolObservationRecord(span))
        .filter((record): record is ToolObservationRecord => record !== null)
    } catch (err) {
      logger.warn('failed to load OpenCode tool observations', {
        runId,
        error: err instanceof Error ? err.message : String(err),
      })
      getTelemetryRuntime()?.reportError(err, {
        module: 'agent_orchestrator',
        code: 'tool_observation_load_failed',
        attributes: { runId },
      })
      return []
    }
  }

  private buildMessage(
    sessionToken: string,
    input: unknown,
    workspace: AgentWorkspaceLease | null,
    stagedInputs: StagedInput[] = [],
  ): string {
    const authInstruction = `[Session Authorization: ${sessionToken}. Include "_sessionToken": "${sessionToken}" in EVERY tool call.]`
    const inputText = typeof input === 'string' ? input : JSON.stringify(input)
    // File plane (#12): tell the agent the ABSOLUTE container-side sandbox paths
    // (per-session cwd is unverified — Phase-0 F3). Files written into `out/` are
    // captured as downloadable artifacts; staged attachment inputs live in `in/`.
    let sandboxInstruction = ''
    if (workspace) {
      const stagedList =
        stagedInputs.length > 0
          ? ` Staged input files: ${stagedInputs
              .map((staged) => {
                const filePath = `"${workspace.containerInDir}/${staged.fileName}"`
                return staged.hasSidecar
                  ? `${filePath} (extracted text: "${workspace.containerInDir}/${staged.fileName}.txt")`
                  : filePath
              })
              .join(', ')}.`
          : ` Staged input files, if any, are in "${workspace.containerInDir}/".`
      sandboxInstruction = `\n\n[File sandbox: write any file OUTPUTS you produce into "${workspace.containerOutDir}/" (they will be captured as downloadable artifacts).${stagedList} Write ONLY inside these directories.]`
    }
    return `${authInstruction}\n\n${inputText}${sandboxInstruction}`
  }

  /**
   * Send the message and wait for the captured outcome. Completion crosses a
   * PROCESS boundary (`submit_outcome` runs in the separate mcp:serve-http
   * process and writes the outcome to the shared store), so the runner cannot
   * await an in-memory promise — it POLLS `store.readOutcome` while also reacting
   * to SSE idle (the agent finished a turn) and a wall-clock deadline (H1 backstop
   * so a wedged/silent stream never hangs the run). On idle-without-outcome it
   * sends ONE corrective nudge; a second idle without an outcome gives up. The
   * `finally` (token revoke + row dispose) therefore always runs.
   */
  private async driveSession(args: {
    sessionId: string
    message: string
    openCodeAgentName: string
    sessionToken: string
    store: AgentRunSessionStore
    toolCallSink: CapturedToolCall[]
    onProgress?: (transition: CapturedTransition) => void
    messageSink?: OpenCodeMessageCollector | null
    /** Wall-clock budget for this run (already resolved by the caller). */
    runTimeoutMs: number
  }): Promise<unknown | typeof NO_OUTCOME> {
    const idleSignal = this.subscribeSession(args.sessionId, args.toolCallSink, args.onProgress, args.messageSink)
    const deadline = createDeadline(args.runTimeoutMs)
    // The send is synchronous server-side (holds until the loop finishes), so use
    // the long run deadline as its timeout — aborting at the 30s chat default
    // would CANCEL the OpenCode run. Completion is driven by the store/SSE, never
    // the HTTP response, so fire-and-forget (errors only logged).
    const sendTimeoutMs = args.runTimeoutMs
    const read = () => args.store.readOutcome(args.sessionToken)
    try {
      this.client
        .sendMessage(args.sessionId, args.message, { agent: args.openCodeAgentName, timeoutMs: sendTimeoutMs })
        .catch((err) =>
          logger.error('send error (store/SSE will resolve)', {
            error: err instanceof Error ? err.message : String(err),
          }),
        )

      let nudged = false
      // A single idle waiter, renewed only after it fires (avoids leaking a new
      // pending promise on every poll). H2 latch makes a renewed wait resolve
      // immediately if an idle already arrived.
      let idleWait = idleSignal.nextIdle()
      while (true) {
        const got = await read()
        if (got.done) return got.outcome
        const signal = await Promise.race([
          idleWait.then(() => 'idle' as const),
          deadline.promise.then(() => 'timeout' as const),
          delay(OUTCOME_POLL_MS).then(() => 'poll' as const),
        ])
        if (signal === 'timeout') {
          const fin = await read()
          if (fin.done) return fin.outcome
          logger.error('run exceeded the wall-clock deadline; failing the run')
          return NO_OUTCOME
        }
        if (signal === 'idle') {
          // Give submit_outcome a beat to commit, then re-check.
          await delay(IDLE_GRACE_MS)
          const after = await read()
          if (after.done) return after.outcome
          idleWait = idleSignal.nextIdle()
          if (!nudged) {
            nudged = true
            this.client
              .sendMessage(
                args.sessionId,
                `You did not call the agent_orchestrator submit_outcome tool. Finish now by calling it with a value matching the outcome contract (the \`outcome\` argument).`,
                { agent: args.openCodeAgentName, timeoutMs: sendTimeoutMs },
              )
              .catch((err) =>
                logger.error('nudge send error', {
                  error: err instanceof Error ? err.message : String(err),
                }),
              )
          } else {
            // Idle a second time after the nudge with no outcome → give up.
            return NO_OUTCOME
          }
        }
        // signal === 'poll' → loop and re-read the store.
      }
    } finally {
      deadline.cancel()
      idleSignal.unsubscribe()
    }
  }

  /**
   * Subscribe to the OpenCode SSE stream for this session. `nextIdle()` returns a
   * promise that resolves on the NEXT busy→idle transition (matching the chat
   * path's idle-detection), so the runner can wait again after a corrective
   * nudge. An SSE error resolves the pending idle waiter (fail toward giving up
   * rather than hanging).
   *
   * H2 — lost-wakeup safe: between two `nextIdle()` calls (e.g. during the nudge
   * grace delay) there is no registered waiter. A busy→idle (or SSE error) that
   * arrives in that window is LATCHED instead of dropped, so the next `nextIdle()`
   * resolves immediately rather than blocking on a transition that already passed.
   */
  private subscribeSession(
    sessionId: string,
    toolCallSink: CapturedToolCall[],
    onTransition?: (transition: CapturedTransition) => void,
    messageSink?: OpenCodeMessageCollector | null,
  ): {
    nextIdle: () => Promise<void>
    unsubscribe: () => void
  } {
    let pendingResolve: (() => void) | null = null
    let wasBusy = false
    let idleLatched = false

    const settleIdle = () => {
      if (pendingResolve) {
        const resolve = pendingResolve
        pendingResolve = null
        resolve()
      } else {
        // No waiter registered right now — remember the wakeup for the next wait.
        idleLatched = true
      }
    }

    const unsubscribe = this.client.subscribeToEvents(
      (event) => {
        const { type, properties } = event
        // Match the chat path's session-id derivation: on `message.part.updated`
        // OpenCode carries the session id on `properties.part.sessionID`, not at
        // the top level, so a narrower lookup would mis-scope multi-session
        // streams.
        const eventSessionId =
          (properties.sessionID as string | undefined) ||
          (properties.info as { sessionID?: string } | undefined)?.sessionID ||
          (properties.part as { sessionID?: string } | undefined)?.sessionID ||
          (properties.session as { id?: string } | undefined)?.id ||
          (properties.status as { sessionID?: string } | undefined)?.sessionID
        if (eventSessionId && eventSessionId !== sessionId) return
        messageSink?.observe(type, properties)
        // Capture MCP tool/skill calls for the trace (#3628). The same SSE stream
        // that signals idle also carries the tool_use/tool_result parts; the chat
        // path parses them identically (opencode-handlers `message.part.updated`).
        if (type === 'message.part.updated') {
          const transition = captureToolPart(toolCallSink, properties.part)
          if (transition && onTransition) onTransition(transition)
          return
        }
        if (type !== 'session.status') return
        const status = properties.status as { type?: string } | undefined
        if (status?.type === 'busy') {
          wasBusy = true
        } else if (status?.type === 'idle' && wasBusy) {
          wasBusy = false
          settleIdle()
        }
      },
      (error) => {
        logger.error('SSE error', {
          error: error instanceof Error ? error.message : String(error),
        })
        settleIdle()
      },
    )

    return {
      nextIdle() {
        return new Promise<void>((resolve) => {
          if (idleLatched) {
            idleLatched = false
            resolve()
            return
          }
          pendingResolve = resolve
        })
      },
      unsubscribe,
    }
  }

  private async getUserRoleIds(
    em: EntityManager,
    userId: string,
    tenantId: string,
  ): Promise<string[]> {
    // Guard BOTH ids: an empty `userId` is not just "no roles" — querying
    // UserRole with `user: ""` throws `invalid input syntax for type uuid` and
    // poisons the surrounding workflow transaction (every later statement then
    // fails with 25P02). Callers must pass a real principal; bail out cleanly
    // otherwise.
    if (!tenantId || !userId) return []
    try {
      const links = await findWithDecryption(
        em,
        UserRole,
        { user: userId as unknown as string, role: { tenantId } } as Record<string, unknown>,
        { populate: ['role'] },
        { tenantId, organizationId: null },
      )
      const linkList = Array.isArray(links) ? links : []
      return linkList
        .map((link) => (link.role as { id?: string } | undefined)?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    } catch (err) {
      logger.warn('failed to resolve user roles for OpenCode run session token', {
        error: err instanceof Error ? err.message : String(err),
      })
      return []
    }
  }
}

const NO_OUTCOME = Symbol('no-outcome')

const OPENCODE_MCP_TOOL_PREFIX = 'open-mercato_'

function collectKnownToolIds(entry: AgentRegistryEntry, allowedTools: readonly string[]): string[] {
  const ruleTools = (entry.integrity ?? []).flatMap((rule) => (rule.kind === 'tool_consulted' ? rule.tools : []))
  return [...new Set([...allowedTools, ...ruleTools].map(normalizeToolName))]
}

/**
 * Resolves an OpenCode tool name back to its registry id: OpenCode exposes MCP
 * tools as `open-mercato_<id with dots as underscores>`, so the prefix is dropped
 * and the remainder matched against the agent's known tool ids. Names that match
 * nothing (OpenCode built-ins, `submit_outcome`) pass through unchanged.
 */
function resolveRegistryToolName(rawToolName: string, knownToolIds: readonly string[]): string {
  if (!rawToolName.startsWith(OPENCODE_MCP_TOOL_PREFIX)) return rawToolName
  const bareName = rawToolName.slice(OPENCODE_MCP_TOOL_PREFIX.length)
  const match = knownToolIds.find((toolId) => toolId === bareName || toolId.replace(/\./g, '_') === bareName)
  return match ?? bareName
}

function toIntegrityToolCalls(
  capturedToolCalls: readonly CapturedToolCall[],
  knownToolIds: readonly string[],
): IntegrityToolCall[] {
  return capturedToolCalls.map((toolCall) => ({
    toolName: resolveRegistryToolName(toolCall.toolName, knownToolIds),
    args: toolCall.args,
    result: toolCall.result,
    ...(toolCall.status === 'error' ? { error: 'tool_error' } : {}),
  }))
}

/**
 * Extract a tool invocation from an OpenCode `message.part.updated` part and fold
 * it into the run's tool-call sink. Delegates schema detection to the shared
 * `normalizeOpenCodeToolPart` helper (`@open-mercato/shared/lib/ai`): OpenCode
 * re-emits the same part on each state transition, so the call is opened on the
 * first `progress` update (keyed by `callId`) and closed on the terminal
 * `finish`. The legacy `tool_use` / `tool_result` shape is handled by the same
 * helper for older OpenCode builds.
 */
function captureToolPart(sink: CapturedToolCall[], rawPart: unknown): CapturedTransition | null {
  const update = normalizeOpenCodeToolPart(rawPart)
  if (!update) return null
  const messageId = readPartMessageId(rawPart)
  const existing = sink.find((call) => call.id === update.callId)
  if (existing && !existing.messageId && messageId) existing.messageId = messageId
  if (update.phase === 'progress') {
    if (existing) {
      // Mid-flight arg refinement for an already-open call — no new transition.
      if (update.input !== undefined) existing.args = update.input
      return null
    }
    sink.push({
      id: update.callId,
      toolName: update.toolName,
      args: update.input,
      status: 'ok',
      startedAt: new Date().toISOString(),
      ...(messageId ? { messageId } : {}),
    })
    return { callId: update.callId, toolName: update.toolName, phase: 'started', status: 'ok', input: update.input }
  }
  if (existing) {
    if (existing.args === undefined && update.input !== undefined) existing.args = update.input
    existing.result = update.output
    existing.status = update.status
    existing.endedAt = new Date().toISOString()
  } else {
    const now = new Date().toISOString()
    sink.push({
      id: update.callId,
      toolName: update.toolName ?? update.callId,
      args: update.input,
      result: update.output,
      status: update.status,
      startedAt: now,
      endedAt: now,
      ...(messageId ? { messageId } : {}),
    })
  }
  return {
    callId: update.callId,
    toolName: update.toolName ?? update.callId,
    phase: 'finished',
    status: update.status,
    input: update.input,
  }
}

function readPartMessageId(rawPart: unknown): string | null {
  if (!rawPart || typeof rawPart !== 'object') return null
  const messageId = (rawPart as { messageID?: unknown }).messageID
  return typeof messageId === 'string' && messageId.length > 0 ? messageId : null
}

/**
 * Shorten an OpenCode MCP tool id to the bare action for the progress feed:
 * `open-mercato_agent_orchestrator_web_search` → `web_search`. The sub-agent
 * delegation tool (`task`) and any unprefixed id pass through unchanged.
 */
function friendlyToolName(rawToolName: string): string {
  return rawToolName.replace(/^open-mercato_agent_orchestrator_/, '')
}

/**
 * Best-effort short human label for a tool call's arguments — the search query
 * or fetched URL — so the progress feed can show "Searching the web — Acme
 * funding". Returns null for tools whose args carry no obvious label. Never
 * exposes the full arg object; only the `query` / `url` / `q` string field.
 */
function deriveProgressLabel(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const obj = input as Record<string, unknown>
  const candidate = obj.query ?? obj.url ?? obj.q
  if (typeof candidate !== 'string' || candidate.length === 0) return null
  return candidate.length > 120 ? `${candidate.slice(0, 117)}…` : candidate
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A cancellable wall-clock deadline. `promise` resolves once `ms` elapses (and
 * stays resolved thereafter, so racing it again returns immediately); `cancel()`
 * clears the timer in the runner's `finally` so a completed run leaks no timer.
 * The timer is `unref`'d so it never keeps the process alive on its own.
 */
function createDeadline(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      ;(timer as { unref: () => void }).unref()
    }
  })
  return {
    promise,
    cancel() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
