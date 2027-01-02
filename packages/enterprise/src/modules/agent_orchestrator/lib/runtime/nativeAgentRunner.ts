import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runAiAgentObject } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime'
import {
  defineAiAgent,
  type AiAgentDefinition,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import { createModelFactory } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import type { AiChatRequestContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/attachment-bridge-types'
import type {
  AiAgentCallObserver,
  AiAgentModelCallEndEvent,
  AiAgentModelCallStartEvent,
  AiAgentPromptResolvedEvent,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { bindRunObservation, createRunObservationCollector } from '@open-mercato/shared/lib/ai/run-observation'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { withAuditCorrelation } from '@open-mercato/shared/lib/commands/auditCorrelationScope'
import { getToolRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import { resolveAgentEffectiveTools, type AgentRegistryEntry } from '../sdk/defineAgent'
import { loadActionVocabulary } from './actionVocabulary'
import { resolveAgentDefinitionHash, resolveRunAgentVersion } from '../trace/definitionHash'
import { buildAgentRunManifestInput, captureManifestTraceparent } from '../trace/runManifestEntry'
import type { RunManifestCapture, RunManifestInput } from '../trace/runManifest'
import { resolveRunCapture } from '../trace/capturePolicy'
import {
  type AgentResult,
  type AttemptedTool,
  type CitableSource,
  type GuardResults,
  type GuardrailSetBody,
  type UntrustedSpan,
} from '../../data/validators'
import { deriveEnvelopeConfidence } from '../../data/proposalEnvelope'
import { GuardrailService, persistVerdict, GUARDRAIL_SET_VERSION } from '../guardrails/guardrailService'
import { resolveCurrentGroundingSet } from '../guardrails/syncGroundingSets'
import {
  attachRawOutputPointer,
  normalizeToolName,
  runOutputPipeline,
  type OutputPipelineResult,
} from '../guardrails/integrity/pipeline'
import { isAgentIntegrityEnforced, resolveIntegritySet } from '../guardrails/integrity/integritySets'
import {
  buildUntrustedInputSpans,
  createUntrustedInputNonce,
  renderUntrustedModelInput,
} from '../guardrails/integrity/untrustedInput'
import type { IntegrityToolCall } from '../guardrails/integrity/types'
import {
  buildToolConsultedPrepareStep,
  collectEnforcedToolSets,
} from '../guardrails/integrity/rules/toolConsulted'
import {
  emitRunFailureDetected,
  emitRunReviewRequested,
  resolveInteractiveInvokerUserId,
} from '../guardrails/integrity/reviewRequestedEvent'
import { integrityOutcomeFromChecks, readCheckRuleId } from '../guardrails/integrity/summary'
import { ContextResolverImpl, ContextModuleNotFoundError } from '../context/contextResolver'
import { resolveContextModule } from '../context/registry'
import {
  getCurrentRunToolCallSink,
  getCurrentRunWebAccess,
  withRunContext,
  type RunToolCallSink,
} from './runContext'
import {
  createRunWebAccess,
  isInputEnteredByPerson,
  markPrivateDataRead,
  toolNamesOfModelCall,
  toolNamesOfStep,
  trackToolCalls,
} from './runWebAccess'
import { resolveInvoker } from '../access/agentInvokeAccess'
import { runWithProviderBudget } from './providerBudget'
import { computeRunCost } from '../pricing/runCost'
import { normalizeAiSdkUsage, normalizeTotalsUsage } from '../pricing/usageNormalizer'
import type { NormalizedUsage, PriceSchedule } from '../pricing/types'
import {
  buildNativeStepRecord,
  extractIgnoredCallSettings,
  captureNativeRunTrace,
  isNativeTraceCaptureEnabled,
  type NativeStepRecord,
} from './nativeTraceCapture'
import { createNativeRunProgressReporter } from './nativeRunProgress'
import { attachModelCallsToSteps, createNativeModelCallCollector } from './nativeModelCallRecorder'
import { ensureRunIntegritySetSynced, storeRunRawOutput } from './integrityRunSupport'
import {
  AgentAttachmentError,
  AgentGuardrailBlockedError,
  AgentOutputInvalidError,
  AgentPrincipalMissingError,
  AgentRunCancelledError,
  AgentRunTimeoutError,
  isProviderAttachmentUnsupportedError,
} from './errors'
import {
  type AgentRunCtx,
  buildCommandContext,
  buildRunInvocationStamp,
  buildRunAuditCorrelation,
  withRunAuditCorrelation,
  createRun,
  completeRun,
  failRun,
  cancelRun,
  createProposal,
  shapeResult,
  type RunIntegrityStamp,
  type RunUsageStamp,
} from './persistence'
import { deriveRunConfidence } from './runConfidence'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  buildStructuredOutputRepairPrompt,
  describeStructuredOutputFailure,
  formatZodValidationErrors,
  readStructuredOutputFailure,
  readStructuredOutputRawText,
  STRUCTURED_OUTPUT_REPAIR_STEP_KIND,
  type StructuredOutputFailure,
  type StructuredOutputRepairReason,
} from './structuredOutputFailure'
import { resolveEffectiveToolAcl } from '../identity/resolveEffectiveToolAcl'
import { resolvePrincipalToolAclRecord } from '../identity/principalDeniedTools'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseFileInputStrict } from './fileInput'
import {
  resolveNativeAttachments,
  type ResolvedNativeAttachments,
} from './nativeAttachmentResolver'
import { resolveNativeRunTimeoutMs } from './runTimeouts'

const logger = createLogger('agent_orchestrator').child({ component: 'native-agent-runner' })

function reportSettleFailure(error: unknown, code: string, runId: string): void {
  logger.warn('native run failure settlement step failed', {
    runId,
    code,
    error: error instanceof Error ? error.message : String(error),
  })
  getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code, attributes: { runId } })
}

/**
 * Default token budget for a TDCR context assembly when the caller does not pass
 * one (Phase 1 — the INVOKE_AGENT node config wires a per-capability budget in a
 * later phase). Conservative; the packer prunes optional fill that exceeds it.
 */
export const DEFAULT_CONTEXT_TOKEN_BUDGET = 4000

export type NativeAgentRunnerDeps = {
  container: AwilixContainer
  commandBus: CommandBus
}

/**
 * The `native` runtime (lightweight-agent-runtime spec Phase 1) — the extracted
 * in-process engine that runs an agent in object mode under the caller scope,
 * validates the structured output against the agent's result schema, persists a
 * thin AgentRun (and, for proposal results, an AgentProposal) through the
 * audited Command path, and returns the typed AgentResult union. Dispatch
 * target for `runtime: 'native'`.
 *
 * Native additions over the pre-extraction `runInProcess`:
 * - `createRun` stamps `runtime: 'native'` + `externalRunId = runId`, so the
 *   post-run trace ingest upserts onto THIS row (never a shadow duplicate);
 * - every AI SDK step is recorded through the object-mode `loop.onStepFinish`
 *   hook and written post-run, best-effort, as `AgentSpan`/`AgentToolCall`
 *   rows (`OM_AGENT_TRACE_CAPTURE=off` escape hatch);
 * - the model call runs under the per-provider LLM budget (concurrency cap +
 *   429/overloaded retry with jittered backoff bounded by the run deadline).
 *
 * Propose-only is structural: the agent is declared read-only, so the AI runtime
 * strips every mutation tool — an agent may only READ (via its allowlisted tools,
 * when it declares any) and PROPOSE. The runner's only writes are AgentRun /
 * AgentProposal via Commands; domain writes happen later through the
 * proposal → disposition → effector path, never the agent itself.
 */
export class NativeAgentRunner {
  private readonly container: AwilixContainer
  private readonly commandBus: CommandBus

  constructor(deps: NativeAgentRunnerDeps) {
    this.container = deps.container
    this.commandBus = deps.commandBus
  }

  async run(
    agentId: string,
    entry: AgentRegistryEntry,
    rawInput: unknown,
    ctx: AgentRunCtx,
  ): Promise<AgentResult> {
    const baseCommandCtx = buildCommandContext(this.container, ctx)
    const { input, files } = parseFileInputStrict(rawInput)
    const hasAttachments = Boolean(files && files.attachments.length > 0)

    const runTimeoutMs = resolveNativeRunTimeoutMs(ctx.runTimeoutMs)
    let preResolvedAcl: Awaited<ReturnType<typeof resolveEffectiveToolAcl>> | null = null
    let earlyRunAbort: RunAbortControl | null = null
    let earlyDeadlineAtMs: number | null = null
    let resolvedAttachments: ResolvedNativeAttachments | null = null

    if (hasAttachments && files) {
      preResolvedAcl = await resolveEffectiveToolAcl(this.container, agentId, entry, ctx)
      earlyRunAbort = createRunAbortControl(runTimeoutMs, ctx.abortSignal, agentId)
      earlyDeadlineAtMs = Date.now() + runTimeoutMs
      try {
        resolvedAttachments = await resolveNativeAttachments({
          container: this.container,
          agentId,
          entry,
          files,
          ctx,
          effectiveAcl: preResolvedAcl,
          signal: earlyRunAbort.signal,
        })
      } catch (attachmentErr) {
        const cancelled = earlyRunAbort.isCancelledByCaller()
        const timedOut = earlyRunAbort.isTimedOut()
        earlyRunAbort.cleanup()
        if (cancelled) throw new AgentRunCancelledError(agentId, ctx.abortSignal?.reason)
        if (timedOut) throw new AgentRunTimeoutError(agentId, runTimeoutMs)
        throw attachmentErr
      }
    }

    let earlyRunAbortCleanup: RunAbortControl | null = earlyRunAbort
    try {
    const definitionHash = resolveAgentDefinitionHash(entry)
    const auditAgent = { agentId, agentVersion: resolveRunAgentVersion({ definitionHash }) }
    const traceEnabled = isNativeTraceCaptureEnabled()
    const runCapture: RunManifestCapture | null = traceEnabled
      ? await resolveRunCapture(this.container, { tenantId: ctx.tenantId, agentId, runSource: ctx.source })
      : null
    const runId = await createRun(this.commandBus, baseCommandCtx, {
      source: ctx.source,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      agentId,
      input,
      inputAttachments: resolvedAttachments?.persistedAttachments ?? null,
      parentRunId: ctx.parentRunId ?? null,
      // `(runtime='native', externalRunId=runId)` is the trace-ingestion
      // idempotency key: the post-run span ingest upserts onto THIS row instead
      // of creating a forever-running shadow duplicate (spec decision H2).
      runtime: 'native',
      stampExternalRunIdFromId: true,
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

    const progress = createNativeRunProgressReporter({
      ctx,
      agentId,
      runId,
      maxSteps: entry.loop?.maxSteps ?? null,
      toolIds: resolveAgentEffectiveTools(entry),
    })
    progress?.report('started')

    // Load the effective tool ACL BEFORE context assembly so both TDCR
    // retrieval (`searchService.search(..., { viewer })`) and the agent's
    // read-only tools execute under the exact same least-privilege boundary —
    // never escalated. In `intersect` mode the agent principal's grants narrow
    // it further. Defensive: if the RBAC service is unavailable, fall back to
    // no features (tool calls and visibility-filtered retrieval fail closed).
    let acl: Awaited<ReturnType<typeof resolveEffectiveToolAcl>>
    if (preResolvedAcl) {
      acl = preResolvedAcl
    } else {
      try {
        acl = await resolveEffectiveToolAcl(this.container, agentId, entry, ctx)
      } catch (aclError) {
        if (aclError instanceof AgentPrincipalMissingError) {
          await failRun(this.commandBus, commandCtx, { runId, errorMessage: aclError.message })
        }
        throw aclError
      }
    }

    // Context overlay (Phase 1): assemble + persist one append-only
    // AgentContextBundle for this run BEFORE the model call (TDCR is on the
    // synchronous INVOKE_AGENT path). Called directly from the run path — there
    // is no pluggable workflow activity registry. Capability = the agent id. Only
    // capabilities that declare a ContextModule get a bundle; the rest are a safe
    // no-op so existing toolless agents are unaffected. Best-effort: an assembly
    // failure must not abort the run (the bundle is evidence, not a gate in P1).
    let untrustedSpans: UntrustedSpan[] = []
    let citableSources: CitableSource[] = []
    let retrievalFailed = false
    if (resolveContextModule(agentId)) {
      try {
        const contextEm = (this.container.resolve('em') as EntityManager).fork()
        const resolver = new ContextResolverImpl(this.container)
        const assembled = await resolver.assemble(contextEm, {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          agentRunId: runId,
          workflowInstanceId: ctx.workflowInstanceId ?? null,
          stepId: ctx.stepId ?? null,
          capability: agentId,
          budget: DEFAULT_CONTEXT_TOKEN_BUDGET,
          ...(runCapture ? { contentCapture: { level: runCapture.level, redactPii: runCapture.redactPii } } : {}),
          viewerContext: {
            userId: ctx.userId,
            invoker: ctx.invoker ?? null,
            runAs: ctx.runAs ?? null,
            effectiveAcl: acl,
            agentEntry: entry,
          },
        })
        untrustedSpans = assembled.untrustedSpans
        citableSources = assembled.citableSources
      } catch (contextErr) {
        if (!(contextErr instanceof ContextModuleNotFoundError)) {
          retrievalFailed = true
          logger.warn('context assembly failed', {
            error: contextErr instanceof Error ? contextErr.message : String(contextErr),
          })
        }
      }
    }

    // PRE-CALL input guardrail (Wave 3, Phase 3): screen the UNTRUSTED
    // document/retrieval spans assembled above for injected-instruction patterns
    // BEFORE the model call. A `block` persists the prompt_injection check + emits
    // `guardrail.tripped`, then fails the step with a typed reason (never reaches
    // disposition); a `warn`/`pass` records the audit rows and proceeds. The
    // always-on output tool-scope backstop holds even if this layer is evaded.
    const integritySet = resolveIntegritySet(entry)
    const untrustedInputSpans = buildUntrustedInputSpans(input, entry.untrustedInputs)
    let integritySetSynced = false
    if (integritySet && entry.untrustedInputs?.length) {
      await ensureRunIntegritySetSynced(this.container, ctx, entry)
      integritySetSynced = true
    }
    const attachmentTextSpans = resolvedAttachments?.textSpans ?? []
    const inputGuardrail = new GuardrailService(this.container)
    const inputVerdict = await inputGuardrail.checkInput({
      capability: agentId,
      untrustedSpans: [...untrustedSpans, ...untrustedInputSpans, ...attachmentTextSpans],
      ...(integritySet && untrustedInputSpans.length > 0 ? { untrustedInputSetVersion: integritySet.version } : {}),
    })
    if (inputVerdict.checks.length > 0) {
      const inputGuardEm = (this.container.resolve('em') as EntityManager).fork()
      const inputScope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId, agentRunId: runId }
      await persistVerdict({ em: inputGuardEm }, inputScope, {
        verdict: inputVerdict,
        capability: agentId,
        phase: 'input',
        proposalId: null,
      })
      if (inputVerdict.result === 'block' && inputVerdict.blockedReason) {
        const detail = '[internal] pre-call guardrail block (prompt_injection)'
        await failRun(this.commandBus, commandCtx, { runId, errorMessage: detail })
        const blockingInputCheck = inputVerdict.checks.find((check) => check.result === 'block')
        throw new AgentGuardrailBlockedError(agentId, detail, {
          phase: inputVerdict.blockedReason.phase,
          kind: inputVerdict.blockedReason.kind,
          guardrailSetVersion: blockingInputCheck?.guardrailSetVersion ?? GUARDRAIL_SET_VERSION,
          ruleId: readCheckRuleId(blockingInputCheck?.evidence),
        })
      }
    }

    const toolAclRecord = resolvePrincipalToolAclRecord(entry, acl)
    const authContext: AiChatRequestContext = {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      features: acl.features,
      isSuperAdmin: acl.isSuperAdmin,
    }

    // Wall-clock deadline for the WHOLE model execution (performance hardening
    // Phase 2) — honors per-run `ctx.runTimeoutMs` (e.g. MCP dispatch or
    // delegate_agent) and falls back to `OM_AGENT_RUN_TIMEOUT_MS`. Combined
    // with `ctx.abortSignal` into one AbortController so cancellation or
    // deadline expiry cooperatively aborts in-flight AI SDK and budget calls.
    const runAbort = earlyRunAbort ?? createRunAbortControl(runTimeoutMs, ctx.abortSignal, agentId)
    earlyRunAbortCleanup = runAbort
    const deadlineAtMs = earlyDeadlineAtMs ?? (Date.now() + runTimeoutMs)

    // Per-step trace recording (Phase 1): the object-mode `loop.onStepFinish`
    // hook (forwarded by the additive ai-assistant change) records one entry per
    // AI SDK step as it happens, so partial traces survive even a failed run.
    const stepRecords: NativeStepRecord[] = []
    const traceparent = traceEnabled ? captureManifestTraceparent() : null
    const runObservation = createRunObservationCollector()
    let promptResolved: AiAgentPromptResolvedEvent | null = null
    const modelCalls = createNativeModelCallCollector({ retainContent: runCapture?.level === 'full' })
    const promptObserver = {
      onPromptResolved(event: AiAgentPromptResolvedEvent): void {
        promptResolved = event
      },
    }
    const runObserver =
      runCapture?.level === 'off'
        ? promptObserver
        : {
            ...promptObserver,
            onModelCallStart(event: AiAgentModelCallStartEvent): void {
              modelCalls.observer.onModelCallStart(event)
            },
            onModelCallEnd(event: AiAgentModelCallEndEvent): void {
              modelCalls.observer.onModelCallEnd(event)
            },
          }
    const traceObserver: AiAgentCallObserver | undefined = progress
      ? {
          ...promptObserver,
          onModelCallStart(event: AiAgentModelCallStartEvent): void {
            if (traceEnabled && runCapture?.level !== 'off') modelCalls.observer.onModelCallStart(event)
            progress.modelCallStarted(event)
          },
          onModelCallEnd(event: AiAgentModelCallEndEvent): void {
            if (traceEnabled && runCapture?.level !== 'off') modelCalls.observer.onModelCallEnd(event)
            progress.modelCallEnded(event)
          },
        }
      : traceEnabled
        ? runObserver
        : undefined
    const webAccess =
      getCurrentRunWebAccess() ?? createRunWebAccess({ inputEnteredByPerson: isInputEnteredByPerson(ctx) })
    if (hasAttachments) markPrivateDataRead(webAccess)
    // The model call ends before any of its tools starts, so a private read
    // limits web access for the tools called next to it as well.
    const effectiveTools = resolveAgentEffectiveTools(entry)
    const primaryObserver: AiAgentCallObserver | undefined =
      effectiveTools.length === 0
        ? traceObserver
        : {
            ...traceObserver,
            onModelCallEnd(event: AiAgentModelCallEndEvent): void | Promise<void> {
              trackToolCalls(webAccess, toolNamesOfModelCall(event))
              return traceObserver?.onModelCallEnd?.(event)
            },
          }
    const integrityRules = entry.integrity?.length ? entry.integrity : null
    const collectToolCalls = integrityRules !== null || effectiveTools.length > 0
    const integrityToolCalls: IntegrityToolCall[] = []
    const parentToolCallSink = getCurrentRunToolCallSink()
    const collectSubRunToolCalls =
      integrityRules?.some(
        (rule) =>
          (rule.kind === 'tool_consulted' && rule.includeSubRuns) ||
          (rule.kind === 'evidence_quote' &&
            'fromToolResult' in rule.source &&
            rule.source.fromToolResult.includeSubRuns),
      ) ?? false
    const subRunToolCalls: IntegrityToolCall[] = []
    const runToolCallSink: RunToolCallSink | undefined =
      collectSubRunToolCalls || parentToolCallSink
        ? (toolCall) => {
            if (collectSubRunToolCalls) subRunToolCalls.push(toolCall)
            parentToolCallSink?.(toolCall)
          }
        : undefined
    const enforcedToolSets =
      integrityRules && isAgentIntegrityEnforced() ? collectEnforcedToolSets(integrityRules) : []
    const toolConsultedPrepareStep =
      enforcedToolSets.length > 0
        ? buildToolConsultedPrepareStep(enforcedToolSets, () => integrityToolCalls)
        : null

    // Live agent-action telemetry (workflows spec Phase 2). When this run is a
    // workflow INVOKE_AGENT step (`ctx.workflowInstanceId` present) and an event bus is
    // resolvable, emit a coarse `workflows.agent.action` per AI-SDK step so the
    // run view can show what the agent is doing WHILE it runs. Best-effort and
    // fully isolated: it never touches agent execution or the parked-step resume,
    // carries no token text or model output, and is skipped entirely for
    // non-workflow (e.g. chat) runs. Steps + tool calls only — token-level
    // streaming is deliberately out of scope (the tool loop uses generateText).
    const buildAgentActionEmitter = (): ((event: unknown) => Promise<void>) | null => {
      const instanceId = ctx.workflowInstanceId
      if (!instanceId || !ctx.tenantId) return null
      let eventBus:
        | { emitEvent: (event: string, payload: Record<string, unknown>) => Promise<void> }
        | undefined
      try {
        eventBus = this.container.resolve('eventBus')
      } catch {
        return null
      }
      if (!eventBus || typeof eventBus.emitEvent !== 'function') return null
      const bus = eventBus
      let stepIndex = 0
      return async (event: unknown): Promise<void> => {
        const raw = event as { toolCalls?: Array<{ toolName?: string }>; finishReason?: string }
        const toolCalls = raw.toolCalls ?? []
        const toolNames = toolCalls.map((call) => call.toolName).filter((name): name is string => !!name)
        const index = stepIndex
        stepIndex += 1
        try {
          await bus.emitEvent('workflows.agent.action', {
            id: instanceId,
            instanceId,
            stepId: ctx.stepId ?? null,
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId ?? null,
            agentId,
            kind: toolNames.length > 0 ? 'tool_call' : 'step_finish',
            ...(toolNames.length > 0 ? { name: toolNames.join(', ') } : {}),
            stepIndex: index,
            toolCallCount: toolCalls.length,
            finishReason: raw.finishReason ?? null,
          })
        } catch {
          // Telemetry is best-effort: a bus failure must never affect the run.
        }
      }
    }
    const emitAgentAction = buildAgentActionEmitter()
    const wireStepFinish =
      traceEnabled ||
      emitAgentAction !== null ||
      progress !== null ||
      collectToolCalls ||
      parentToolCallSink !== undefined
    const onAgentStepFinish = async (event: unknown): Promise<void> => {
      trackToolCalls(webAccess, toolNamesOfStep(event))
      if (traceEnabled || collectToolCalls || parentToolCallSink) {
        const record = buildNativeStepRecord(event, Date.now())
        stepRecords.push(traceEnabled ? record : { ...record, toolCalls: [] })
        if (collectToolCalls || parentToolCallSink) {
          for (const toolCall of record.toolCalls) {
            const integrityToolCall: IntegrityToolCall = {
              toolName: toolCall.toolName,
              args: toolCall.args,
              result: toolCall.result,
              ...(toolCall.error ? { error: toolCall.error.code } : {}),
            }
            if (collectToolCalls) integrityToolCalls.push(integrityToolCall)
            parentToolCallSink?.(integrityToolCall)
          }
        }
      }
      progress?.stepFinished(event)
      if (emitAgentAction) await emitAgentAction(event)
    }

    // Provider budget key: the same resolution the model call performs. Fail
    // open to a shared 'unknown' bucket — a resolution failure here must
    // surface from the model call itself, not the budget gate.
    const providerId = this.resolveProviderId(entry)

    const modelStartMs = Date.now()
    const renderedInput = renderUntrustedModelInput(input, entry.untrustedInputs, createUntrustedInputNonce())
    let rawObject: unknown
    let structuredFailure: StructuredOutputFailure | null = null
    let fallbackUsage: { inputTokens?: number; outputTokens?: number } | null = null
    let fallbackIgnoredSettings: ReturnType<typeof extractIgnoredCallSettings> = []
    let primaryFinishReason: string | undefined
    // Usage + estimated-cost stamp for the terminal transition (data-honesty
    // spec §3.2): tokens summed from the recorded steps (or the object-mode
    // fallback usage), cost from the static pricing table for the model that
    // actually answered (last step's resolved id beats the declared default).
    // Null tokens or an unknown model keep cost null — the UI renders `—`.
    // Usage + estimated-cost stamp for the terminal transition (cost accounting
    // spec): every model request is normalized (cache / reasoning split) and
    // priced on its own with the schedule in force — tenant override, synced
    // catalog or built-in snapshot — for the model that actually answered.
    // An unpriced model keeps cost null; the UI renders `—`.
    let runPriceSchedule: PriceSchedule | null = null
    const buildUsageStamp = async (): Promise<RunUsageStamp> => {
      const summed = stepRecords.reduce(
        (acc, step) => ({
          inputTokens: acc.inputTokens + step.usage.inputTokens,
          outputTokens: acc.outputTokens + step.usage.outputTokens,
        }),
        { inputTokens: 0, outputTokens: 0 },
      )
      const inputTokens =
        stepRecords.length > 0 ? summed.inputTokens : (fallbackUsage?.inputTokens ?? null)
      const outputTokens =
        stepRecords.length > 0 ? summed.outputTokens : (fallbackUsage?.outputTokens ?? null)
      if (inputTokens == null && outputTokens == null) return {}
      const resolvedModelId = [...stepRecords]
        .reverse()
        .find((step) => step.modelId && step.modelId !== 'unknown')?.modelId
      const requests: NormalizedUsage[] =
        stepRecords.length > 0
          ? stepRecords
              .map((step) => step.usageDetail ?? normalizeTotalsUsage(step.usage.inputTokens, step.usage.outputTokens))
              .filter((usage): usage is NormalizedUsage => usage != null)
          : [normalizeAiSdkUsage(fallbackUsage) ?? normalizeTotalsUsage(inputTokens, outputTokens)].filter(
              (usage): usage is NormalizedUsage => usage != null,
            )
      let em: EntityManager | null = null
      try {
        em = (this.container.resolve('em') as EntityManager).fork()
      } catch {
        em = null
      }
      const cost = await computeRunCost(em, {
        model: resolvedModelId ?? entry.defaultModel ?? null,
        provider: this.resolveProviderId(entry),
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        requests,
      }).catch((err: unknown) => {
        logger.warn('run cost computation failed', { runId, error: err instanceof Error ? err.message : String(err) })
        return null
      })
      runPriceSchedule = cost?.schedule ?? null
      return {
        inputTokens,
        outputTokens,
        ...(cost?.usageDetail ? { usageDetail: cost.usageDetail as unknown as Record<string, unknown> } : {}),
        ...(cost && cost.costMicros != null
          ? {
              costMinor: cost.costMinor,
              costMicros: cost.costMicros,
              currency: cost.currency,
              pricingVersionId: cost.pricingVersionId,
              costBreakdown: cost.costBreakdown as unknown as Record<string, unknown>,
            }
          : {}),
      }
    }
    const persistedAttachments = resolvedAttachments?.persistedAttachments ?? null
    const attachmentManifestSummary =
      persistedAttachments && persistedAttachments.length > 0
        ? {
            count: persistedAttachments.length,
            totalBytes: persistedAttachments.reduce((sum, item) => sum + item.fileSize, 0),
            mediaTypes: persistedAttachments.map((item) => item.mimeType),
          }
        : null
    const attachmentTraceSummary =
      attachmentManifestSummary && persistedAttachments
        ? {
            ...attachmentManifestSummary,
            digests: persistedAttachments.map((item) => item.sha256),
          }
        : null
    const buildManifest = (): RunManifestInput | null => {
      try {
        return buildAgentRunManifestInput({
          entry,
          runtime: 'native',
          promptResolved,
          observation: runObservation.snapshot(),
          traceparent,
          capture: runCapture,
          toolAcl: toolAclRecord,
          ...(attachmentManifestSummary ? { inputAttachments: attachmentManifestSummary } : {}),
        })
      } catch (err) {
        logger.warn('native run manifest build failed', {
          runId,
          error: err instanceof Error ? err.message : String(err),
        })
        getTelemetryRuntime()?.reportError(err, {
          module: 'agent_orchestrator',
          code: 'run_manifest_build_failed',
          attributes: { runId },
        })
        return null
      }
    }
    const captureTrace = async (): Promise<void> => {
      if (!traceEnabled) return
      // AWAITED, not fire-and-forget. `dispositionService` decides whether a
      // proposal may act unattended by counting this run's spans the instant the
      // runner returns (`traceComplete`), so scheduling the capture in the
      // background raced that read: a run whose spans landed a few milliseconds
      // late was held as `trace_incomplete`, making auto-approval a function of
      // I/O timing rather than of policy. The cost is a handful of row inserts on
      // a path that has just paid for a model call.
      //
      // The capture catches internally; the defensive catch here guarantees a
      // rejected capture can never fail the run regardless of the capture
      // implementation.
      const attached = attachModelCallsToSteps(stepRecords, modelCalls.records())
      await captureNativeRunTrace(
        this.container,
        { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
        {
          runId,
          agentId,
          steps: attached.steps,
          startedAtMs: modelStartMs,
          endedAtMs: Date.now(),
          fallbackUsage,
          fallbackModel: entry.defaultModel ?? null,
          fallbackCall: attached.fallbackCall,
          ...(fallbackIgnoredSettings.length > 0 ? { fallbackIgnoredSettings } : {}),
          manifest: buildManifest(),
          priceSchedule: runPriceSchedule,
          ...(attachmentTraceSummary ? { inputAttachments: attachmentTraceSummary } : {}),
          ...(runCapture ? { captureLevel: runCapture.level, redactPii: runCapture.redactPii } : {}),
        },
      ).catch((err: unknown) => {
        logger.warn('native trace capture rejected for run', {
          runId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }
    const settleCancelled = async (): Promise<never> => {
      const reason = formatAbortReason(ctx.abortSignal?.reason)
      try {
        await cancelRun(this.commandBus, commandCtx, {
          runId,
          reason,
          ...(await buildUsageStamp()),
        })
      } catch (cancelRunError) {
        reportSettleFailure(cancelRunError, 'agent_orchestrator.native_cancel_run_failed', runId)
      }
      try {
        await captureTrace()
      } catch (captureError) {
        reportSettleFailure(captureError, 'agent_orchestrator.native_trace_capture_failed', runId)
      }
      throw new AgentRunCancelledError(agentId, ctx.abortSignal?.reason)
    }

    const settleTimedOut = async (): Promise<never> => {
      try {
        await failRun(this.commandBus, commandCtx, {
          runId,
          errorMessage: `[internal] agent run exceeded the ${runTimeoutMs}ms wall-clock deadline`,
          ...(await buildUsageStamp()),
        })
      } catch (failRunError) {
        reportSettleFailure(failRunError, 'agent_orchestrator.native_fail_run_failed', runId)
      }
      try {
        await captureTrace()
      } catch (captureError) {
        reportSettleFailure(captureError, 'agent_orchestrator.native_trace_capture_failed', runId)
      }
      throw new AgentRunTimeoutError(agentId, runTimeoutMs)
    }

    try {
      if (runAbort.isCancelledByCaller()) {
        await settleCancelled()
      }

      let primarySchemaError: { issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; code?: unknown; message?: unknown }>; message?: string } | null = null
      let repairReason: StructuredOutputRepairReason | null = null
      let primaryRawText: string | undefined

      const uiAgentDefinition: AiAgentDefinition | undefined =
        entry.definitionSource === 'ui'
          ? defineAiAgent({
              id: entry.id,
              moduleId: entry.moduleId || 'agent_orchestrator',
              label: entry.label,
              description: entry.description,
              systemPrompt: entry.effectiveInstructions ?? entry.instructions,
              allowedTools: entry.effectiveTools ?? entry.tools,
              executionMode: 'object',
              readOnly: true,
              mutationPolicy: 'read-only',
              ...(entry.defaultProvider ? { defaultProvider: entry.defaultProvider } : {}),
              ...(entry.defaultModel ? { defaultModel: entry.defaultModel } : {}),
              ...(entry.modelSettings ? { modelSettings: entry.modelSettings } : {}),
              ...(entry.loop ? { loop: entry.loop } : {}),
              output: { schemaName: entry.id.replace(/\W+/g, '_'), schema: entry.modelSchema ?? entry.schema },
              ...(entry.requiredFeatures ? { requiredFeatures: entry.requiredFeatures } : {}),
              ...(entry.acceptedMediaTypes?.length ? { acceptedMediaTypes: [...entry.acceptedMediaTypes] } : {}),
            })
          : undefined

      try {
        // Bind this run's id as the current in-process run so a `delegate_agent`
        // tool call (from a sub-agent-capable agent) can stamp `parent_run_id` on
        // its nested run for traceability (Phase 4).
        // `ctx.source` rides the async context so a nested `delegate_agent` call
        // inherits the eval tag instead of being recorded as production traffic.
        const modelExecution = bindRunObservation(runObservation, () =>
          withRunContext(
            runId,
            () =>
              withAuditCorrelation(buildRunAuditCorrelation(ctx, runId, auditAgent), () =>
                runWithProviderBudget({ providerId, deadlineAtMs, abortSignal: runAbort.signal }, async () => {
                  const objectResult = await runAiAgentObject({
                    agentId,
                    ...(uiAgentDefinition ? { agentDefinition: uiAgentDefinition } : {}),
                    input: renderedInput,
                    authContext,
                    container: this.container,
                    output: { schemaName: agentId.replace(/\W+/g, '_'), schema: entry.modelSchema ?? entry.schema },
                    // Propose-only agents stay read-only: run a read-only tool loop so the
                    // agent can gather data (via its own tools or skill-contributed tools)
                    // before proposing. The runtime auto-falls back to a plain structured
                    // generate when no tools resolve, so toolless agents are unaffected.
                    // Writes never execute directly (read-only policy + proposal → effector).
                    enableTools: true,
                    trace: { persist: false },
                    ...(resolvedAttachments && resolvedAttachments.preResolvedParts.length > 0
                      ? { preResolvedAttachments: resolvedAttachments.preResolvedParts }
                      : {}),
                    abortSignal: runAbort.signal,
                    ...(ctx.callSettings ? { callSettings: ctx.callSettings } : {}),
                    ...(primaryObserver ? { observe: primaryObserver } : {}),
                    ...(wireStepFinish
                      ? {
                          loop: {
                            onStepFinish: onAgentStepFinish,
                            ...(toolConsultedPrepareStep ? { prepareStep: toolConsultedPrepareStep } : {}),
                          },
                        }
                      : {}),
                  })
                  // Object mode defaults to `mode: 'generate'`, resolving `.object` directly.
                  if (objectResult.mode === 'stream') {
                    return await objectResult.object
                  }
                  fallbackUsage = objectResult.usage ?? null
                  fallbackIgnoredSettings = extractIgnoredCallSettings(objectResult.warnings)
                  primaryFinishReason = objectResult.finishReason
                  return objectResult.object
                }),
              ),
            ctx.source,
            resolveInvoker(ctx) ?? undefined,
            runToolCallSink,
            agentId,
            runAbort.signal,
            webAccess,
          ),
        )
        const raced = await Promise.race([
          modelExecution,
          runAbort.racePromise,
        ])
        if (raced === RUN_CANCELLED) {
          void modelExecution.then(
            () => undefined,
            () => undefined,
          )
          await settleCancelled()
        }
        if (raced === RUN_TIMED_OUT) {
          // The run is settled as timed out: swallow the late-arriving model
          // settle (result OR rejection) so it can neither complete the run nor
          // surface as an unhandled rejection.
          void modelExecution.then(
            () => undefined,
            () => undefined,
          )
          await settleTimedOut()
        }
        rawObject = entry.normalizeModelOutput ? entry.normalizeModelOutput(raced) : raced
        const initialParse = entry.schema.safeParse(rawObject)
        if (!initialParse.success) {
          primarySchemaError = initialParse.error
          repairReason = 'schema_invalid'
        }
      } catch (err) {
        if (err instanceof AgentRunCancelledError || err instanceof AgentRunTimeoutError) {
          throw err
        }
        if (runAbort.isCancelledByCaller()) {
          await settleCancelled()
        }
        if (runAbort.isTimedOut()) {
          await settleTimedOut()
        }
        if (
          resolvedAttachments &&
          resolvedAttachments.preResolvedParts.length > 0 &&
          isProviderAttachmentUnsupportedError(err)
        ) {
          const unsupportedErr = new AgentAttachmentError(
            'agent_attachment_model_unsupported',
            'Target model rejected input attachment content',
            { cause: err },
          )
          await failRun(this.commandBus, commandCtx, {
            runId,
            errorMessage: unsupportedErr.message,
            ...(await buildUsageStamp()),
          })
          await captureTrace()
          throw unsupportedErr
        }
        // When provider-native structured output fails (`AI_NoObjectGeneratedError`
        // or `AI_NoOutputGeneratedError`), recover any parseable JSON and judge it
        // against the authored schema (and run at most 1 repair turn unless the
        // agent explicitly opted out). A code agent with `outputRepair: false`
        // preserves the legacy rethrow behavior.
        const detectedFailure = readStructuredOutputFailure(err)
        if (detectedFailure && (entry.modelSchema || entry.outputRepair !== false)) {
          structuredFailure = detectedFailure
          logger.warn('structured output failed; judging the answer against the authored schema', {
            runId,
            agentId,
            reason: structuredFailure.reason,
          })
          if (structuredFailure.usage && stepRecords.length === 0) fallbackUsage = structuredFailure.usage
          rawObject =
            structuredFailure.recovered !== undefined && entry.normalizeModelOutput
              ? entry.normalizeModelOutput(structuredFailure.recovered)
              : structuredFailure.recovered
          const recoveredParse = entry.schema.safeParse(rawObject)
          if (!recoveredParse.success) {
            primarySchemaError = recoveredParse.error
            repairReason = structuredFailure.reason
            primaryRawText = readStructuredOutputRawText(err)
          }
        } else {
          const message = err instanceof Error ? err.message : String(err)
          await failRun(this.commandBus, commandCtx, { runId, errorMessage: message, ...(await buildUsageStamp()) })
          await captureTrace()
          throw err
        }
      }

      // Bounded 1-turn tool-free repair retry: when structured output failed
      // generation or schema validation, give the model one formatting-only turn
      // (`enableTools: false`) with the redacted Zod errors and bounded prior
      // tool observations, respecting abortSignal, deadline, and callSettings.
      const primaryEndedAtMs = Date.now()
      if (
        primarySchemaError !== null &&
        repairReason !== null &&
        entry.outputRepair !== false &&
        !runAbort.isCancelledByCaller() &&
        !runAbort.isTimedOut() &&
        primaryEndedAtMs < deadlineAtMs
      ) {
        if (stepRecords.length === 0) {
          const primaryCall = modelCalls.records()[0]
          const primaryUsage = fallbackUsage ?? primaryCall?.usage ?? null
          const primaryUsageDetail = normalizeAiSdkUsage(primaryUsage)
          stepRecords.push({
            modelId: primaryCall?.responseModel ?? primaryCall?.requestModel ?? entry.defaultModel ?? 'unknown',
            finishReason: primaryFinishReason ?? primaryCall?.finishReason ?? (structuredFailure ? 'error' : 'stop'),
            usage: {
              inputTokens: primaryUsage?.inputTokens ?? 0,
              outputTokens: primaryUsage?.outputTokens ?? 0,
            },
            ...(primaryUsageDetail ? { usageDetail: primaryUsageDetail } : {}),
            toolCalls: [],
            endedAtMs: primaryEndedAtMs,
            ...(fallbackIgnoredSettings.length > 0 ? { ignoredSettings: fallbackIgnoredSettings } : {}),
          })
          fallbackUsage = null
          fallbackIgnoredSettings = []
        }

        const repairPrompt = buildStructuredOutputRepairPrompt({
          renderedInput,
          failureReason: repairReason,
          validationSummary: formatZodValidationErrors(primarySchemaError),
          previousOutput: repairReason === 'no_output' ? undefined : (rawObject ?? primaryRawText),
          toolCalls: integrityToolCalls,
        })
        const repairModelCalls = createNativeModelCallCollector({ retainContent: runCapture?.level === 'full' })
        const repairObserver =
          runCapture?.level === 'off'
            ? undefined
            : {
                onPromptResolved(event: AiAgentPromptResolvedEvent): void {
                  if (!promptResolved) promptResolved = event
                },
                onModelCallStart(event: AiAgentModelCallStartEvent): void {
                  repairModelCalls.observer.onModelCallStart(event)
                },
                onModelCallEnd(event: AiAgentModelCallEndEvent): void {
                  repairModelCalls.observer.onModelCallEnd(event)
                },
              }

        let repairUsage: { inputTokens?: number; outputTokens?: number } | null = null
        let repairIgnoredSettings: ReturnType<typeof extractIgnoredCallSettings> = []
        let repairFinishReason: string | undefined

        const recordRepairStep = (fallbackFinishReason: string): void => {
          const repairCall = repairModelCalls.records()[0]
          const effectiveUsage = repairUsage ?? repairCall?.usage ?? null
          const repairUsageDetail = normalizeAiSdkUsage(effectiveUsage)
          stepRecords.push({
            modelId: repairCall?.responseModel ?? repairCall?.requestModel ?? entry.defaultModel ?? 'unknown',
            finishReason: repairFinishReason ?? repairCall?.finishReason ?? fallbackFinishReason,
            usage: {
              inputTokens: effectiveUsage?.inputTokens ?? 0,
              outputTokens: effectiveUsage?.outputTokens ?? 0,
            },
            ...(repairUsageDetail ? { usageDetail: repairUsageDetail } : {}),
            toolCalls: [],
            endedAtMs: Date.now(),
            stepKind: STRUCTURED_OUTPUT_REPAIR_STEP_KIND,
            ...(repairCall ? { call: repairCall } : {}),
            ...(repairIgnoredSettings.length > 0 ? { ignoredSettings: repairIgnoredSettings } : {}),
          })
        }

        progress?.report('repairing')
        logger.warn('attempting bounded 1-turn structured-output repair retry', {
          runId,
          agentId,
          reason: repairReason,
        })

        try {
          const repairExecution = bindRunObservation(runObservation, () =>
            withRunContext(
              runId,
              () =>
                withAuditCorrelation(buildRunAuditCorrelation(ctx, runId, auditAgent), () =>
                  runWithProviderBudget({ providerId, deadlineAtMs, abortSignal: runAbort.signal }, async () => {
                    const repairResult = await runAiAgentObject({
                      agentId,
                      ...(uiAgentDefinition ? { agentDefinition: uiAgentDefinition } : {}),
                      input: repairPrompt,
                      authContext,
                      container: this.container,
                      output: { schemaName: agentId.replace(/\W+/g, '_'), schema: entry.modelSchema ?? entry.schema },
                      // Repair turn MUST never invoke tools.
                      enableTools: false,
                      trace: { persist: false },
                      ...(resolvedAttachments && resolvedAttachments.preResolvedParts.length > 0
                        ? { preResolvedAttachments: resolvedAttachments.preResolvedParts }
                        : {}),
                      abortSignal: runAbort.signal,
                      ...(ctx.callSettings ? { callSettings: ctx.callSettings } : {}),
                      ...(traceEnabled && repairObserver ? { observe: repairObserver } : {}),
                    })
                    if (repairResult.mode === 'stream') {
                      return await repairResult.object
                    }
                    repairUsage = repairResult.usage ?? null
                    repairIgnoredSettings = extractIgnoredCallSettings(repairResult.warnings)
                    repairFinishReason = repairResult.finishReason
                    return repairResult.object
                  }),
                ),
              ctx.source,
              resolveInvoker(ctx) ?? undefined,
              runToolCallSink,
              agentId,
              runAbort.signal,
              webAccess,
            ),
          )
          const repairRaced = await Promise.race([
            repairExecution,
            runAbort.racePromise,
          ])
          if (repairRaced === RUN_CANCELLED) {
            void repairExecution.then(
              () => undefined,
              () => undefined,
            )
            await settleCancelled()
          }
          if (repairRaced === RUN_TIMED_OUT) {
            void repairExecution.then(
              () => undefined,
              () => undefined,
            )
            await settleTimedOut()
          }
          recordRepairStep('stop')
          rawObject = entry.normalizeModelOutput ? entry.normalizeModelOutput(repairRaced) : repairRaced
          structuredFailure = null
        } catch (repairErr) {
          if (repairErr instanceof AgentRunCancelledError || repairErr instanceof AgentRunTimeoutError) {
            throw repairErr
          }
          if (runAbort.isCancelledByCaller()) {
            await settleCancelled()
          }
          if (runAbort.isTimedOut()) {
            await settleTimedOut()
          }
          const repairFailure = readStructuredOutputFailure(repairErr)
          if (repairFailure) {
            if (repairFailure.usage) repairUsage = repairFailure.usage
            recordRepairStep('error')
            structuredFailure = repairFailure
            rawObject =
              repairFailure.recovered !== undefined && entry.normalizeModelOutput
                ? entry.normalizeModelOutput(repairFailure.recovered)
                : repairFailure.recovered
          } else {
            if (repairModelCalls.records().length > 0 || repairUsage !== null) {
              recordRepairStep('error')
            }
            const message = repairErr instanceof Error ? repairErr.message : String(repairErr)
            await failRun(this.commandBus, commandCtx, { runId, errorMessage: message, ...(await buildUsageStamp()) })
            await captureTrace()
            throw repairErr
          }
        }
      }
    } finally {
      runAbort.cleanup()
    }

    if (ctx.abortSignal?.aborted) {
      await settleCancelled()
    }

    progress?.report('validating')

    // POST-CALL output guardrail hook (Phase 1): the per-capability proposal
    // contract IS the agent's declared outcome schema; the capability IS the
    // agentId. Schema-validity and a tool-scope backstop are recorded as
    // append-only AgentGuardrailCheck rows for full audit BEFORE the run can fail.
    // Resolve the capability's CURRENT grounding set (Wave 3, Phase 4). Present
    // only for capabilities declared factual + synced (setup.ts) — non-factual
    // capabilities resolve null and the grounding gate is skipped entirely. Read
    // through a forked EM, scoped by org; a resolution failure must not abort the
    // run (the other output checks still run), so it is best-effort.
    let grounding:
      | { set: GuardrailSetBody; groundingSetVersion: string; citableSources: CitableSource[] }
      | undefined
    try {
      const groundingEm = (this.container.resolve('em') as EntityManager).fork()
      const groundingSet = await resolveCurrentGroundingSet(
        groundingEm,
        { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
        agentId,
      )
      if (groundingSet) {
        grounding = {
          set: groundingSet.body as GuardrailSetBody,
          groundingSetVersion: groundingSet.version,
          citableSources,
        }
      }
    } catch (groundingErr) {
      logger.warn('grounding set resolution failed', {
        error: groundingErr instanceof Error ? groundingErr.message : String(groundingErr),
      })
    }

    if (integrityRules && integritySet && !integritySetSynced) await ensureRunIntegritySetSynced(this.container, ctx, entry)

    const failRunAfterUnexpectedError = async (err: unknown, integrityStamp: RunIntegrityStamp = {}): Promise<void> => {
      const message = err instanceof Error ? err.message : String(err)
      try {
        await failRun(this.commandBus, commandCtx, {
          runId,
          errorMessage: message,
          ...(await buildUsageStamp()),
          ...integrityStamp,
        })
      } catch (failRunError) {
        reportSettleFailure(failRunError, 'agent_orchestrator.native_fail_run_failed', runId)
      }
      try {
        await captureTrace()
      } catch (captureError) {
        reportSettleFailure(captureError, 'agent_orchestrator.native_trace_capture_failed', runId)
      }
    }

    const guardrailService = new GuardrailService(this.container)
    let integrityOutcome: OutputPipelineResult | null = null
    try {
      integrityOutcome = integrityRules
        ? await runOutputPipeline({
            entry,
            rawObject,
            input,
            toolCalls: integrityToolCalls,
            ...(collectSubRunToolCalls ? { subRunToolCalls } : {}),
            citableSources,
            ...(retrievalFailed ? { retrievalFailed: true } : {}),
            grounding,
            guardrailService,
            capability: agentId,
            allowedTools: effectiveTools,
            attemptedTools: buildAttemptedTools(integrityToolCalls),
            guardrailSetVersion: integritySet?.version ?? GUARDRAIL_SET_VERSION,
            scope: {
              tenantId: ctx.tenantId,
              organizationId: ctx.organizationId,
              principal: { userId: ctx.userId || null },
            },
            container: this.container,
            shadow: !isAgentIntegrityEnforced(),
          })
        : null
    } catch (err) {
      await failRunAfterUnexpectedError(err)
      throw err
    }
    const rawOutputPointer = integrityOutcome?.changed
      ? await storeRunRawOutput(this.container, ctx, runId, integrityOutcome.rawOutput)
      : null
    const verdict = integrityOutcome
      ? rawOutputPointer
        ? attachRawOutputPointer(integrityOutcome.verdict, integrityOutcome.changedCheckIndexes, rawOutputPointer)
        : integrityOutcome.verdict
      : await guardrailService.checkOutput({
          capability: agentId,
          schema: entry.schema,
          output: rawObject,
          ...(collectToolCalls
            ? { allowedTools: effectiveTools, attemptedTools: buildAttemptedTools(integrityToolCalls) }
            : { allowedTools: entry.tools }),
          grounding,
        })
    const guardEm = (this.container.resolve('em') as EntityManager).fork()
    const guardScope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId, agentRunId: runId }
    const integrityStamp: RunIntegrityStamp = {
      integrityOutcome: integrityOutcomeFromChecks(verdict.checks),
      rawOutputKey: rawOutputPointer?.key ?? null,
    }

    const parsed = entry.schema.safeParse(integrityOutcome ? integrityOutcome.finalOutput : rawObject)
    if (!parsed.success || verdict.result === 'block') {
      // Persist the block check(s) + emit `guardrail.tripped` BEFORE failing the
      // run, then preserve the existing AgentOutputInvalidError fail semantics.
      // Output checks at this point have no proposal yet → proposalId null.
      await persistVerdict({ em: guardEm }, guardScope, {
        verdict,
        capability: agentId,
        phase: 'output',
        proposalId: null,
      })
      const detail = parsed.success
        ? 'guardrail block'
        : structuredFailure
          ? `${describeStructuredOutputFailure(structuredFailure)}: ${parsed.error.message}`
          : parsed.error.message
      await failRun(this.commandBus, commandCtx, {
        runId,
        errorMessage: detail,
        ...(await buildUsageStamp()),
        ...integrityStamp,
      })
      await captureTrace()
      const blocked = verdict.blockedReason
      if (blocked) {
        const blockingCheck = verdict.checks.find((check) => check.result === 'block')
        throw new AgentGuardrailBlockedError(agentId, detail, {
          phase: blocked.phase,
          kind: blocked.kind,
          guardrailSetVersion: blockingCheck?.guardrailSetVersion ?? GUARDRAIL_SET_VERSION,
          ruleId: readCheckRuleId(blockingCheck?.evidence),
        })
      }
      throw new AgentOutputInvalidError(agentId, detail)
    }

    // Pass/warn: persist the audit rows (one per check). A pass verdict records
    // pass rows but otherwise does NOT change behavior; warn proceeds + flags.
    let outputGuardResults: GuardResults
    let result: AgentResult
    try {
      outputGuardResults = await persistVerdict({ em: guardEm }, guardScope, {
        verdict,
        capability: agentId,
        phase: 'output',
        proposalId: null,
      })

      result = shapeResult(entry.resultKind, parsed.data, agentId)

      // Live-path allowedActions enforcement for UI-defined proposal agents (pre-persistence).
      // Scoped strictly to `entry.definitionSource === 'ui'` so static code/file agents keep
      // their existing executeProposal / action_vocabulary behavior untouched.
      if (entry.definitionSource === 'ui' && result.kind === 'proposal' && entry.allowedActions != null) {
        const vocabulary = await loadActionVocabulary()
        if (!vocabulary.available) {
          throw new AgentOutputInvalidError(
            agentId,
            'action vocabulary is unavailable; refusing to persist UI agent proposal',
          )
        }
        const allowed = new Set(entry.allowedActions)
        for (const option of result.proposal.options) {
          for (const action of option.actions) {
            const inAllowed = allowed.has(action.type)
            const inCatalogue =
              vocabulary.commandIds.has(action.type) || vocabulary.activityTypeIds.has(action.type)
            if (!inAllowed || !inCatalogue) {
              throw new AgentOutputInvalidError(
                agentId,
                `proposed action "${action.type}" is not permitted by allowedActions or the active action catalogue`,
              )
            }
          }
        }
      }

      await completeRun(this.commandBus, commandCtx, {
        runId,
        output: result,
        resultKind: entry.resultKind,
        confidence: deriveRunConfidence(result),
        ...(await buildUsageStamp()),
        ...integrityStamp,
      })
    } catch (err) {
      await failRunAfterUnexpectedError(err, integrityStamp)
      throw err
    }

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
        guardResults: [
          ...outputGuardResults,
          ...inputVerdict.checks
            .filter((check) => check.result === 'warn')
            .map(({ kind, result, guardrailSetVersion }) => ({ kind, result, guardrailSetVersion })),
        ],
      })
    }

    const runEventBase = {
      agentRunId: runId,
      agentId,
      workflowInstanceId: ctx.workflowInstanceId ?? null,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      invokedByUserId: resolveInteractiveInvokerUserId(ctx),
    }
    await emitRunReviewRequested({ ...runEventBase, reviewRequest: integrityOutcome?.reviewRequest })
    await emitRunFailureDetected({ ...runEventBase, failureReport: integrityOutcome?.failureReport })

    // Span persistence, after the audited persistence tail so a capture failure
    // changes nothing about the run. Awaited: the caller disposes the proposal
    // this run just created, and that decision reads the trace.
    await captureTrace()

    return result
    } finally {
      earlyRunAbortCleanup?.cleanup()
    }
  }

  /**
   * Resolve the provider id the model call will use, purely for the budget key.
   * Mirrors the model factory resolution `runAiAgentObject` performs; fails
   * open to `'unknown'` so budget-key resolution can never fail a run the
   * model call itself would have served.
   */
  private resolveProviderId(entry: AgentRegistryEntry): string {
    try {
      const factory = createModelFactory(this.container)
      const resolution = factory.resolveModel({
        moduleId: entry.moduleId,
        agentDefaultModel: entry.defaultModel,
        agentDefaultProvider: entry.defaultProvider,
      })
      return resolution.providerId
    } catch {
      return 'unknown'
    }
  }
}

const RUN_TIMED_OUT = Symbol('agent-run-timed-out')
const RUN_CANCELLED = Symbol('agent-run-cancelled')

function formatAbortReason(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim().length > 0) return reason.message.trim()
  if (typeof reason === 'string' && reason.trim().length > 0) return reason.trim()
  return '[internal] agent run cancelled'
}

function resolveToolIsMutation(toolName: string): boolean | undefined {
  try {
    const tool = getToolRegistry().getTool(toolName) as { isMutation?: boolean } | undefined
    return tool ? tool.isMutation === true : undefined
  } catch {
    return undefined
  }
}

/**
 * Maps the run's in-memory tool calls to the `tool_scope` backstop input: model-safe
 * names (`a__b`) are normalized back to registry ids, and `isMutation` comes from the
 * tool registry when the tool is known there.
 */
function buildAttemptedTools(toolCalls: readonly IntegrityToolCall[]): AttemptedTool[] {
  const seen = new Set<string>()
  const attempted: AttemptedTool[] = []
  for (const toolCall of toolCalls) {
    const name = normalizeToolName(toolCall.toolName)
    if (!name || seen.has(name)) continue
    seen.add(name)
    const isMutation = resolveToolIsMutation(name)
    attempted.push(isMutation === undefined ? { name } : { name, isMutation })
  }
  return attempted
}

type RunAbortControl = {
  signal: AbortSignal
  racePromise: Promise<typeof RUN_CANCELLED | typeof RUN_TIMED_OUT>
  isCancelledByCaller: () => boolean
  isTimedOut: () => boolean
  cleanup: () => void
}

/**
 * Combines the run's wall-clock deadline and optional caller `AbortSignal` into
 * one cancellable `AbortController`. Both the timer (unref'd) and the caller
 * signal listener are cleaned up in `cleanup()` so completed runs leak neither.
 */
function createRunAbortControl(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  agentId: string,
): RunAbortControl {
  const controller = new AbortController()
  let cancelledByCaller = false
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let resolveRace: ((outcome: typeof RUN_CANCELLED | typeof RUN_TIMED_OUT) => void) | null = null

  const racePromise = new Promise<typeof RUN_CANCELLED | typeof RUN_TIMED_OUT>((resolve) => {
    resolveRace = resolve
  })

  const onCallerAbort = (): void => {
    if (cancelledByCaller) return
    cancelledByCaller = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!controller.signal.aborted) controller.abort(callerSignal?.reason)
    resolveRace?.(RUN_CANCELLED)
  }

  if (callerSignal?.aborted) {
    onCallerAbort()
  } else {
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
    timer = setTimeout(() => {
      timer = null
      if (cancelledByCaller) return
      timedOut = true
      if (!controller.signal.aborted) {
        controller.abort(new AgentRunTimeoutError(agentId, timeoutMs))
      }
      resolveRace?.(RUN_TIMED_OUT)
    }, timeoutMs)
    const maybeUnref = timer as { unref?: () => void }
    if (typeof maybeUnref.unref === 'function') maybeUnref.unref()
  }

  return {
    signal: controller.signal,
    racePromise,
    isCancelledByCaller: () => cancelledByCaller || callerSignal?.aborted === true,
    isTimedOut: () => timedOut && !cancelledByCaller && callerSignal?.aborted !== true,
    cleanup() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort)
      }
    },
  }
}
