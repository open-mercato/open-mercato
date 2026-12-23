import { createHash, randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { z } from 'zod'
import { executeTool as executeRegisteredTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-executor'
import { loadAllModuleTools } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader'
import { getToolRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import { resolveMcpExposureConfig } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-exposure'
import { resolveExternalRuntimeToolMutationMode } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-tool-policies'
import {
  isMutationTool,
  mapToolResultToAuditOutcome,
  recordMcpToolCall,
  type McpToolCallAuditEntry,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-audit'
import {
  EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS,
  resolveExternalRuntimeTimeoutMs,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/external-runtime-exposure'
import type {
  McpToolContext,
  McpToolDefinition,
  ToolExecutionResult,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { withAuditCorrelation } from '@open-mercato/shared/lib/commands/auditCorrelationScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AgentSpan, AgentToolCall } from '../../data/entities'
import { emitAgentOrchestratorEvent } from '../../events'
import { withAgentActor, withRuntimeAuditWrite } from '../identity/agentWriteScope'
import { registerAgentKindNoBypassSubscriber } from '../identity/agentNoBypassSubscriber'
import { loadPrincipalAcl } from '../identity/resolveEffectiveToolAcl'
import { resolveRunAsForAgent } from '../identity/resolveRunAsForAgent'
import { GEN_AI_ATTRIBUTES } from '../trace/genAiAttributes'
import { redactSecrets } from '../trace/redactToolSummary'
import { SUMMARY_CHAR_LIMIT } from '../trace/traceIngestionService'
import {
  externalToolRuntimeKey,
  isExternalToolRunCallable,
  loadExternalToolRun,
  type ExternalToolRun,
  type ExternalToolRunScope,
} from './externalToolRunAccess'

const logger = createLogger('agent_orchestrator').child({ component: 'external-tool-gateway' })

const IN_FLIGHT_KEY = Symbol.for('@open-mercato/agent_orchestrator/external-tool-gateway/in-flight')

function resolveInFlightCalls(): Map<string, Promise<AgentExternalToolResult>> {
  const registry = globalThis as typeof globalThis & {
    [IN_FLIGHT_KEY]?: Map<string, Promise<AgentExternalToolResult>>
  }
  return (registry[IN_FLIGHT_KEY] ??= new Map())
}

export const AGENT_EXTERNAL_TOOL_GATEWAY_DI_KEY = 'agentExternalToolGateway'
export const EXTERNAL_TOOL_SPAN_ID_PREFIX = 'external-tool:'
export const EXTERNAL_TOOL_CHANNEL = 'external-runtime'
export const EXTERNAL_TOOL_RATE_LIMIT_ENV = 'OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE'
export const EXTERNAL_TOOL_RATE_LIMIT_DEFAULT_PER_MINUTE = 30
export const EXTERNAL_TOOL_RATE_LIMIT_KEY_PREFIX = 'agent_external_tool'

const REPLAYABLE_ATTRIBUTE = 'om.external_tool.replayable'
const ERROR_CODE_ATTRIBUTE = 'om.external_tool.error_code'
const CHANNEL_ATTRIBUTE = 'om.tool.channel'
const RUNTIME_ATTRIBUTE = 'om.external_tool.runtime'
const CALL_IN_PROGRESS_CODE = 'call_in_progress'
/**
 * How long past the tool's time budget an unfinished execution claim is still
 * treated as in flight. Older claims belong to a process that died mid-call:
 * the side effect may or may not have landed, so the call is never re-executed
 * and a retry gets `duplicate_call` instead of `call_in_progress`.
 */
export const EXTERNAL_TOOL_CLAIM_STALE_GRACE_MS = 60 * 1000

export type AgentExternalToolSubject = { entityType: string; id: string }

export type AgentExternalToolScope = {
  tenantId: string
  organizationId: string
  subject?: AgentExternalToolSubject | null
}

export type AgentExternalToolRequest = {
  runId: string
  toolName: string
  args: unknown
  allowedTools: readonly string[]
  idempotencyKey: string
  scope: AgentExternalToolScope
}

export type AgentExternalToolGatewayErrorCode =
  | 'invalid_request'
  | 'run_not_found'
  | 'run_not_active'
  | 'tool_not_allowed'
  | 'agent_principal_missing'
  | 'duplicate_call'
  | 'call_in_progress'
  | 'unavailable'

export type AgentExternalToolExecutorErrorCode = NonNullable<ToolExecutionResult['errorCode']>

export type AgentExternalToolErrorCode = AgentExternalToolGatewayErrorCode | AgentExternalToolExecutorErrorCode

export type AgentExternalToolResult =
  | { ok: true; result: unknown; replayed?: boolean }
  | { ok: false; error: AgentExternalToolErrorCode }

export interface AgentExternalToolGateway {
  execute(request: AgentExternalToolRequest): Promise<AgentExternalToolResult>
}

export type ExternalToolPrincipal = {
  userId: string
  onBehalfOfUserId: string | null
  features: string[]
  isSuperAdmin: boolean
}

export type StoredExternalToolCall = {
  replayable: boolean
  result: unknown
  /** Set while the call's durable execution claim is held and no result has been recorded yet. */
  pendingSince?: Date | null
}

export type ExternalToolCallClaim = {
  run: ExternalToolRun
  externalSpanId: string
  toolName: string
  startedAt: Date
  idempotencyKeyHash: string
}

export type ExternalToolCallRecord = {
  run: ExternalToolRun
  externalSpanId: string
  toolName: string
  args: unknown
  result: unknown
  replayable: boolean
  status: 'ok' | 'error'
  errorCode: string | null
  startedAt: Date
  endedAt: Date
  idempotencyKeyHash: string
  /** The deterministic span id of the execution claim this record finishes; absent for calls refused before a claim. */
  claimedExternalSpanId?: string | null
}

export type ExternalToolProgressEvent = {
  run: ExternalToolRun
  toolName: string
  callId: string
  phase: 'started' | 'finished'
  status: 'running' | 'ok' | 'error'
}

type ExecuteToolFn = typeof executeRegisteredTool

export type ExternalToolRateLimitDecision =
  | { allowed: true }
  | { allowed: false; reason: 'rate_limited' | 'unavailable' }

type RateLimiterContainer = {
  resolve<T>(name: string): T
  hasRegistration?: (name: string) => boolean
}

export function resolveExternalToolRateLimitPerMinute(env: Record<string, string | undefined>): number {
  return parseNumberWithDefault(env[EXTERNAL_TOOL_RATE_LIMIT_ENV], EXTERNAL_TOOL_RATE_LIMIT_DEFAULT_PER_MINUTE, {
    min: 1,
    integer: true,
  })
}

export function buildExternalToolRateLimitKey(run: Pick<ExternalToolRun, 'id' | 'tenantId'>): string {
  return `${run.tenantId}:run:${run.id}`
}

/**
 * Consumes one point of the run's per-minute tool budget through the shared
 * `rateLimiterService`. Without a registered limiter the call is allowed (the
 * deployment runs without rate limiting); a limiter that is registered but
 * fails or degrades refuses the call (fail closed).
 */
export async function consumeExternalToolRunRateLimit(
  container: RateLimiterContainer,
  run: Pick<ExternalToolRun, 'id' | 'tenantId'>,
  env: Record<string, string | undefined>,
): Promise<ExternalToolRateLimitDecision> {
  const canCheckRegistration = typeof container.hasRegistration === 'function'
  if (canCheckRegistration && container.hasRegistration?.('rateLimiterService') !== true) return { allowed: true }
  let service: RateLimiterService | null | undefined
  try {
    service = container.resolve<RateLimiterService | null | undefined>('rateLimiterService')
  } catch {
    return canCheckRegistration ? { allowed: false, reason: 'unavailable' } : { allowed: true }
  }
  if (!service) return { allowed: true }
  try {
    const result = await service.consume(buildExternalToolRateLimitKey(run), {
      points: resolveExternalToolRateLimitPerMinute(env),
      duration: 60,
      keyPrefix: EXTERNAL_TOOL_RATE_LIMIT_KEY_PREFIX,
    })
    if (result.degraded) return { allowed: false, reason: 'unavailable' }
    return result.allowed ? { allowed: true } : { allowed: false, reason: 'rate_limited' }
  } catch {
    return { allowed: false, reason: 'unavailable' }
  }
}

export type AgentExternalToolGatewayDeps = {
  loadRun?: (runId: string, scope: ExternalToolRunScope) => Promise<ExternalToolRun | null>
  resolvePrincipal?: (run: ExternalToolRun) => Promise<ExternalToolPrincipal | null>
  executeTool?: ExecuteToolFn
  loadTools?: () => Promise<void>
  getTool?: (toolName: string) => McpToolDefinition | undefined
  findStoredCall?: (run: ExternalToolRun, externalSpanId: string) => Promise<StoredExternalToolCall | null>
  claimCall?: (claim: ExternalToolCallClaim) => Promise<'claimed' | 'taken'>
  recordCall?: (record: ExternalToolCallRecord) => Promise<'written' | 'duplicate'>
  recordAudit?: (entry: McpToolCallAuditEntry) => Promise<void>
  emitProgress?: (event: ExternalToolProgressEvent) => Promise<void>
  checkRateLimit?: (run: ExternalToolRun) => Promise<ExternalToolRateLimitDecision>
  env?: Record<string, string | undefined>
  now?: () => number
  generateId?: () => string
  /** Process-local coalescing of concurrent duplicates; the durable claim is what keeps replicas apart. */
  inFlightCalls?: Map<string, Promise<AgentExternalToolResult>>
}

const requestSchema = z.object({
  runId: z.string().uuid(),
  toolName: z.string().min(1).max(200),
  allowedTools: z.array(z.string().min(1).max(200)).max(500),
  idempotencyKey: z.string().min(1).max(1024),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid(),
    subject: z
      .object({ entityType: z.string().min(1).max(200), id: z.string().min(1).max(200) })
      .nullable()
      .optional(),
  }),
})

type GatewayAuditInput = {
  run: ExternalToolRun | null
  scope: ExternalToolRunScope
  toolName: string
  args: unknown
  principalUserId: string | null
  outcome: McpToolCallAuditEntry['outcome']
  errorCode: string | null
  durationMs: number
  isMutation: boolean
  correlationId: string
}

type PreparedCall = {
  run: ExternalToolRun
  principal: ExternalToolPrincipal
  tool: McpToolDefinition | undefined
  request: AgentExternalToolRequest
  externalSpanId: string
  idempotencyKeyHash: string
}

function reportFailure(error: unknown, code: string, attributes: Record<string, string>): void {
  logger.warn('External tool gateway step failed', {
    code,
    ...attributes,
    err: error instanceof Error ? error.message : String(error),
  })
  getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code, attributes })
}

export function hashExternalToolIdempotencyKey(toolName: string, idempotencyKey: string): string {
  return createHash('sha256').update(`${toolName}\n${idempotencyKey}`).digest('hex')
}

export function externalToolSpanId(idempotencyKeyHash: string): string {
  return `${EXTERNAL_TOOL_SPAN_ID_PREFIX}${idempotencyKeyHash}`
}

function isReplayableValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  try {
    return JSON.stringify(value).length <= SUMMARY_CHAR_LIMIT
  } catch {
    return false
  }
}

function toStoredSummary(value: unknown): unknown {
  if (value === undefined || value === null) return null
  try {
    const serialized = JSON.stringify(value)
    if (serialized.length <= SUMMARY_CHAR_LIMIT) return value
    return { _truncated: true, preview: serialized.slice(0, SUMMARY_CHAR_LIMIT) }
  } catch {
    return { _unserializable: true }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function forkEm(container: AwilixContainer): EntityManager {
  return (container.resolve('em') as EntityManager).fork()
}

function externalToolSpanAttributes(
  run: ExternalToolRun,
  toolName: string,
  idempotencyKeyHash: string,
  replayable: boolean,
  errorCode: string | null,
): Record<string, unknown> {
  return {
    [GEN_AI_ATTRIBUTES.toolName]: toolName,
    [GEN_AI_ATTRIBUTES.toolCallId]: idempotencyKeyHash,
    [CHANNEL_ATTRIBUTE]: EXTERNAL_TOOL_CHANNEL,
    [RUNTIME_ATTRIBUTE]: externalToolRuntimeKey(run),
    [REPLAYABLE_ATTRIBUTE]: replayable,
    ...(errorCode ? { [ERROR_CODE_ATTRIBUTE]: errorCode } : {}),
  }
}

function externalToolSpanScope(run: ExternalToolRun) {
  return { agentRunId: run.id, tenantId: run.tenantId, organizationId: run.organizationId }
}

/**
 * Durable execution claim, taken BEFORE the tool runs: inserts the call's
 * `tool` span under its deterministic id with no `ended_at`. The unique index
 * `agent_spans_run_external_uq` lets exactly one contender (across every app
 * replica) insert it; the others get `taken` and must not execute. The claim
 * holder finishes the same row with `writeExternalToolCallRecord`.
 */
export async function claimExternalToolCall(
  em: EntityManager,
  claim: ExternalToolCallClaim,
): Promise<'claimed' | 'taken'> {
  const scope = externalToolSpanScope(claim.run)
  const existing = await em.count(AgentSpan, { ...scope, externalSpanId: claim.externalSpanId })
  if (existing > 0) return 'taken'
  const sequence = await em.count(AgentSpan, scope)
  em.persist(
    em.create(AgentSpan, {
      ...scope,
      id: randomUUID(),
      externalSpanId: claim.externalSpanId,
      sequence,
      name: claim.toolName,
      kind: 'tool',
      startedAt: claim.startedAt,
      endedAt: null,
      durationMs: null,
      status: 'error',
      attributes: externalToolSpanAttributes(claim.run, claim.toolName, claim.idempotencyKeyHash, false, CALL_IN_PROGRESS_CODE),
    }),
  )
  try {
    await withRuntimeAuditWrite(() => em.flush())
  } catch (error) {
    if (error instanceof UniqueConstraintViolationException) return 'taken'
    throw error
  }
  return 'claimed'
}

/**
 * Records the outcome of one call: finishes the claimed `tool` span (a failed
 * call moves off the deterministic id, so a retry may execute again) and adds
 * its `AgentToolCall`, in one flush under the runtime-audit write scope. A
 * call refused before any claim appends a fresh span. `duplicate` when the
 * span id already holds a finished call.
 */
export async function writeExternalToolCallRecord(
  em: EntityManager,
  record: ExternalToolCallRecord,
): Promise<'written' | 'duplicate'> {
  const scope = externalToolSpanScope(record.run)
  const durationMs = Math.max(0, record.endedAt.getTime() - record.startedAt.getTime())
  const attributes = externalToolSpanAttributes(
    record.run,
    record.toolName,
    record.idempotencyKeyHash,
    record.replayable,
    record.errorCode,
  )
  const claimed = record.claimedExternalSpanId
    ? await em.findOne(AgentSpan, { ...scope, externalSpanId: record.claimedExternalSpanId })
    : null
  if (claimed?.endedAt) return 'duplicate'
  let spanId: string
  if (claimed) {
    spanId = claimed.id
    claimed.externalSpanId = record.externalSpanId
    claimed.endedAt = record.endedAt
    claimed.durationMs = durationMs
    claimed.status = record.status
    claimed.attributes = attributes
  } else {
    const existing = await em.count(AgentSpan, { ...scope, externalSpanId: record.externalSpanId })
    if (existing > 0) return 'duplicate'
    const sequence = await em.count(AgentSpan, scope)
    spanId = randomUUID()
    em.persist(
      em.create(AgentSpan, {
        ...scope,
        id: spanId,
        externalSpanId: record.externalSpanId,
        sequence,
        name: record.toolName,
        kind: 'tool',
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        durationMs,
        status: record.status,
        attributes,
      }),
    )
  }
  em.persist(
    em.create(AgentToolCall, {
      ...scope,
      id: randomUUID(),
      spanId,
      toolName: record.toolName,
      requestSummary: toStoredSummary(redactSecrets(record.args)),
      responseSummary: record.status === 'ok' ? toStoredSummary(redactSecrets(record.result)) : null,
      status: record.status,
      latencyMs: durationMs,
      errorMessage: record.errorCode,
    }),
  )
  try {
    await withRuntimeAuditWrite(() => em.flush())
  } catch (error) {
    if (error instanceof UniqueConstraintViolationException) return 'duplicate'
    throw error
  }
  return 'written'
}

/**
 * Reads the call held under its deterministic span id. Only claimed or
 * successful calls carry that id: an unfinished span is a claim still in
 * flight (`pendingSince`), a finished one a result that may be replayed
 * (unless it was too large to store whole).
 */
export async function findStoredExternalToolCall(
  em: EntityManager,
  run: ExternalToolRun,
  externalSpanId: string,
): Promise<StoredExternalToolCall | null> {
  const scope = { tenantId: run.tenantId, organizationId: run.organizationId }
  const span = await em.findOne(AgentSpan, { ...scope, agentRunId: run.id, externalSpanId })
  if (!span) return null
  if (!span.endedAt) return { replayable: false, result: null, pendingSince: span.startedAt }
  const attributes = isRecord(span.attributes) ? span.attributes : {}
  const toolCall = await findOneWithDecryption(
    em,
    AgentToolCall,
    { ...scope, agentRunId: run.id, spanId: span.id },
    undefined,
    scope,
  )
  return {
    replayable: attributes[REPLAYABLE_ATTRIBUTE] === true && toolCall !== null,
    result: toolCall?.responseSummary ?? null,
  }
}

/**
 * The principal a tool call of an external run executes as: the execution
 * identity stored on the run when it was parked (agent principal + on-behalf-of
 * user, as the native run would carry), so audit attribution and the approval
 * requester match the native path. A run parked without a stored identity
 * falls back to resolving the agent's principal for the stored invoking user.
 */
export async function resolveExternalToolPrincipal(
  container: AwilixContainer,
  run: ExternalToolRun,
): Promise<ExternalToolPrincipal | null> {
  const ctx = { tenantId: run.tenantId, organizationId: run.organizationId, userId: run.userId ?? '' }
  let runAs: Awaited<ReturnType<typeof resolveRunAsForAgent>> = run.runAs ?? null
  if (!runAs) {
    try {
      runAs = await resolveRunAsForAgent(container, { agentId: run.agentId, ctx })
    } catch {
      return null
    }
  }
  if (!runAs) return null
  const acl = await loadPrincipalAcl(container, run.agentId, runAs.agentUserId, ctx)
  return {
    userId: runAs.agentUserId,
    onBehalfOfUserId: runAs.onBehalfOfUserId ?? null,
    features: [...acl.features],
    isSuperAdmin: acl.isSuperAdmin,
  }
}

function buildAuditEntry(input: GatewayAuditInput): McpToolCallAuditEntry {
  return {
    toolName: input.toolName,
    tenantId: input.run?.tenantId ?? input.scope.tenantId,
    organizationId: input.run?.organizationId ?? input.scope.organizationId,
    sessionUserId: input.principalUserId,
    channel: EXTERNAL_TOOL_CHANNEL,
    mcpServer: null,
    apiKeyId: null,
    sessionKeyId: null,
    principal: 'external_runtime',
    outcome: input.outcome,
    errorCode: input.errorCode,
    durationMs: input.durationMs,
    isMutation: input.isMutation,
    agentId: input.run?.agentId ?? null,
    agentRunId: input.run?.id ?? null,
    correlationId: input.correlationId,
    args: input.args,
  }
}

function toGatewayResult(result: ToolExecutionResult): AgentExternalToolResult {
  if (result.success) return { ok: true, result: result.result ?? null }
  return { ok: false, error: result.errorCode ?? 'EXECUTION_ERROR' }
}

function buildRunCorrelation(run: ExternalToolRun, correlationId: string): Record<string, string> {
  const correlation: Record<string, string> = { agentRunId: run.id, agentId: run.agentId, correlationId }
  if (run.parentRunId) correlation.parentAgentRunId = run.parentRunId
  if (run.workflowInstanceId) correlation.workflowInstanceId = run.workflowInstanceId
  return correlation
}

/**
 * The AO external tool gateway: runs one allow-listed, externally exposed AI
 * tool for an external-runtime run (e.g. an ElevenLabs server-tool call).
 *
 * The gateway owns what the shared executor cannot know: the binding
 * allow-list, the run (same tenant/org, still `waiting_external` and before
 * `external_expires_at`), the agent principal the tool runs as, idempotent
 * replay, the per-tool time budget and
 * the run trace. Idempotency is durable: before the tool runs, the call takes
 * an execution claim (its trace span inserted under the deterministic id and
 * the run's unique index), so across app replicas one idempotency key
 * executes at most once; a contender that loses the claim replays the stored
 * result, or answers `call_in_progress` (retryable) while the holder still
 * runs it. Exposure, ACL, subject pinning, validation, write opt-in,
 * destructive refusal and mutation mode stay in `executeTool`
 * (`channel: 'external-runtime'`). Tenant, organization and subject come only
 * from the run and the caller's stored scope, never from tool arguments.
 */
export function createAgentExternalToolGateway(
  container: AwilixContainer,
  deps: AgentExternalToolGatewayDeps = {},
): AgentExternalToolGateway {
  const loadRun = deps.loadRun ?? ((runId, scope) => loadExternalToolRun(forkEm(container), runId, scope))
  const resolvePrincipal = deps.resolvePrincipal ?? ((run) => resolveExternalToolPrincipal(container, run))
  const executeTool = deps.executeTool ?? executeRegisteredTool
  const loadTools = deps.loadTools ?? loadAllModuleTools
  const getTool = deps.getTool ?? ((toolName: string) => getToolRegistry().getTool(toolName))
  const findStoredCall =
    deps.findStoredCall ?? ((run, externalSpanId) => findStoredExternalToolCall(forkEm(container), run, externalSpanId))
  const claimCall = deps.claimCall ?? ((claim) => claimExternalToolCall(forkEm(container), claim))
  const recordCall = deps.recordCall ?? ((record) => writeExternalToolCallRecord(forkEm(container), record))
  const recordAudit = deps.recordAudit ?? ((entry) => recordMcpToolCall(container, entry))
  const emitProgress =
    deps.emitProgress ??
    (async (event: ExternalToolProgressEvent) => {
      await emitAgentOrchestratorEvent('agent_orchestrator.run.progress', {
        id: event.run.id,
        runId: event.run.id,
        agentId: event.run.agentId,
        tenantId: event.run.tenantId,
        organizationId: event.run.organizationId,
        callId: event.callId,
        tool: event.toolName,
        phase: event.phase,
        status: event.status,
        channel: EXTERNAL_TOOL_CHANNEL,
      })
    })
  const env = deps.env ?? process.env
  const checkRateLimit =
    deps.checkRateLimit ?? ((run: ExternalToolRun) => consumeExternalToolRunRateLimit(container, run, env))
  const now = deps.now ?? Date.now
  const generateId = deps.generateId ?? randomUUID
  const inFlight = deps.inFlightCalls ?? resolveInFlightCalls()

  async function safeAudit(input: GatewayAuditInput): Promise<void> {
    try {
      await recordAudit(buildAuditEntry(input))
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_tool_audit_failed', { toolName: input.toolName })
    }
  }

  async function safeRecord(record: ExternalToolCallRecord): Promise<void> {
    try {
      const outcome = await recordCall(record)
      if (outcome === 'duplicate' && record.status === 'ok') {
        logger.warn('External tool call result found its claimed span already finished', {
          runId: record.run.id,
          toolName: record.toolName,
        })
      }
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_tool_trace_failed', {
        runId: record.run.id,
        toolName: record.toolName,
      })
    }
  }

  function safeProgress(event: ExternalToolProgressEvent): void {
    void emitProgress(event).catch((error: unknown) => {
      logger.warn('run.progress emit failed', {
        runId: event.run.id,
        err: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async function refuse(
    run: ExternalToolRun,
    request: AgentExternalToolRequest,
    errorCode: AgentExternalToolErrorCode,
    idempotencyKeyHash: string,
    principalUserId: string | null,
  ): Promise<AgentExternalToolResult> {
    const startedAt = new Date(now())
    await safeRecord({
      run,
      externalSpanId: `${externalToolSpanId(idempotencyKeyHash)}:${generateId()}`,
      toolName: request.toolName,
      args: request.args,
      result: null,
      replayable: false,
      status: 'error',
      errorCode,
      startedAt,
      endedAt: startedAt,
      idempotencyKeyHash,
    })
    await safeAudit({
      run,
      scope: request.scope,
      toolName: request.toolName,
      args: request.args,
      principalUserId,
      outcome: 'denied',
      errorCode,
      durationMs: 0,
      isMutation: false,
      correlationId: generateId(),
    })
    return { ok: false, error: errorCode }
  }

  function answerStored(stored: StoredExternalToolCall, timeoutMs: number): AgentExternalToolResult {
    if (stored.pendingSince) {
      const stale = now() - stored.pendingSince.getTime() > timeoutMs + EXTERNAL_TOOL_CLAIM_STALE_GRACE_MS
      return { ok: false, error: stale ? 'duplicate_call' : 'call_in_progress' }
    }
    if (!stored.replayable) return { ok: false, error: 'duplicate_call' }
    return { ok: true, result: stored.result, replayed: true }
  }

  async function runCall(prepared: PreparedCall, startedAtMs: number): Promise<AgentExternalToolResult> {
    const { run, principal, tool, request, externalSpanId, idempotencyKeyHash } = prepared
    const correlationId = generateId()
    const isMutation = isMutationTool(tool)
    const exposure = resolveMcpExposureConfig(env)
    const resolvedWritePolicy =
      isMutation && tool
        ? await resolveExternalRuntimeToolMutationMode(container, tool, {
            tenantId: run.tenantId,
            organizationId: run.organizationId,
            env,
            bypassCache: true,
          })
        : null
    safeProgress({ run, toolName: request.toolName, callId: idempotencyKeyHash, phase: 'started', status: 'running' })

    const context: McpToolContext = {
      tenantId: run.tenantId,
      organizationId: run.organizationId,
      userId: principal.userId,
      container,
      userFeatures: principal.features,
      isSuperAdmin: principal.isSuperAdmin,
    }
    const invoke = () =>
      executeTool(request.toolName, request.args, context, {
        channel: 'external-runtime',
        mutationMode: resolvedWritePolicy?.effective ?? exposure.mutationMode,
        explicitDirectMode: resolvedWritePolicy
          ? resolvedWritePolicy.explicitDirectMode
          : exposure.explicitDirectMode === true,
        externalScope: {
          runId: run.id,
          runtimeKey: externalToolRuntimeKey(run),
          ...(request.scope.subject ? { subject: request.scope.subject } : {}),
        },
        requester: { userId: principal.onBehalfOfUserId ?? principal.userId, apiKeyId: null },
        correlationId,
      })
    const invokeAsPrincipal = (): Promise<ToolExecutionResult> => {
      if (isMutation) return invoke()
      try {
        registerAgentKindNoBypassSubscriber(container.resolve('em') as EntityManager)
      } catch {
        logger.debug('No-bypass subscriber registration skipped for external tool call')
      }
      return withAgentActor({ agentUserId: principal.userId, onBehalfOfUserId: principal.onBehalfOfUserId }, invoke)
    }

    let execution: ToolExecutionResult
    try {
      execution = await withAuditCorrelation(buildRunCorrelation(run, correlationId), invokeAsPrincipal)
    } catch (error) {
      reportFailure(error, 'agent_orchestrator.external_tool_execution_failed', {
        runId: run.id,
        toolName: request.toolName,
      })
      execution = { success: false, errorCode: 'EXECUTION_ERROR' }
    }

    const endedAtMs = now()
    const result = toGatewayResult(execution)
    const replayable = result.ok && isReplayableValue(result.result)
    await safeRecord({
      run,
      externalSpanId: result.ok ? externalSpanId : `${externalSpanId}:${generateId()}`,
      toolName: request.toolName,
      args: request.args,
      result: result.ok ? result.result : null,
      replayable,
      status: result.ok ? 'ok' : 'error',
      errorCode: result.ok ? null : result.error,
      startedAt: new Date(startedAtMs),
      endedAt: new Date(endedAtMs),
      idempotencyKeyHash,
      claimedExternalSpanId: externalSpanId,
    })
    await safeAudit({
      run,
      scope: request.scope,
      toolName: request.toolName,
      args: request.args,
      principalUserId: principal.userId,
      outcome: mapToolResultToAuditOutcome(execution),
      errorCode: execution.errorCode ?? null,
      durationMs: Math.max(0, endedAtMs - startedAtMs),
      isMutation,
      correlationId,
    })
    safeProgress({
      run,
      toolName: request.toolName,
      callId: idempotencyKeyHash,
      phase: 'finished',
      status: result.ok ? 'ok' : 'error',
    })
    return result
  }

  function withinBudget(
    call: Promise<AgentExternalToolResult>,
    timeoutMs: number,
    run: ExternalToolRun,
    toolName: string,
  ): Promise<AgentExternalToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<AgentExternalToolResult>((resolve) => {
      timer = setTimeout(() => {
        logger.warn('External tool call exceeded its time budget', { runId: run.id, toolName, timeoutMs })
        resolve({ ok: false, error: 'unavailable' })
      }, timeoutMs)
    })
    return Promise.race([call, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  return {
    async execute(rawRequest: AgentExternalToolRequest): Promise<AgentExternalToolResult> {
      const parsed = requestSchema.safeParse(rawRequest)
      if (!parsed.success) {
        logger.warn('External tool call refused: invalid request', { toolName: rawRequest?.toolName })
        return { ok: false, error: 'invalid_request' }
      }
      const request: AgentExternalToolRequest = {
        runId: parsed.data.runId,
        toolName: parsed.data.toolName,
        args: rawRequest.args,
        allowedTools: parsed.data.allowedTools,
        idempotencyKey: parsed.data.idempotencyKey,
        scope: {
          tenantId: parsed.data.scope.tenantId,
          organizationId: parsed.data.scope.organizationId,
          subject: parsed.data.scope.subject ?? null,
        },
      }
      const idempotencyKeyHash = hashExternalToolIdempotencyKey(request.toolName, request.idempotencyKey)
      const externalSpanId = externalToolSpanId(idempotencyKeyHash)

      let run: ExternalToolRun | null
      try {
        run = await loadRun(request.runId, request.scope)
      } catch (error) {
        reportFailure(error, 'agent_orchestrator.external_tool_run_load_failed', { toolName: request.toolName })
        return { ok: false, error: 'unavailable' }
      }
      if (!run) {
        await safeAudit({
          run: null,
          scope: request.scope,
          toolName: request.toolName,
          args: request.args,
          principalUserId: null,
          outcome: 'denied',
          errorCode: 'run_not_found',
          durationMs: 0,
          isMutation: false,
          correlationId: generateId(),
        })
        return { ok: false, error: 'run_not_found' }
      }
      if (!isExternalToolRunCallable(run, now())) {
        await safeAudit({
          run,
          scope: request.scope,
          toolName: request.toolName,
          args: request.args,
          principalUserId: null,
          outcome: 'denied',
          errorCode: 'run_not_active',
          durationMs: 0,
          isMutation: false,
          correlationId: generateId(),
        })
        return { ok: false, error: 'run_not_active' }
      }
      if (!request.allowedTools.includes(request.toolName)) {
        return refuse(run, request, 'tool_not_allowed', idempotencyKeyHash, null)
      }

      try {
        await loadTools()
      } catch (error) {
        reportFailure(error, 'agent_orchestrator.external_tool_registry_failed', { toolName: request.toolName })
        return { ok: false, error: 'unavailable' }
      }
      const tool = getTool(request.toolName)
      const timeoutMs = tool ? resolveExternalRuntimeTimeoutMs(tool) : EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS

      const inFlightKey = `${run.id}:${externalSpanId}`
      const pending = inFlight.get(inFlightKey)
      if (pending) return withinBudget(pending, timeoutMs, run, request.toolName)

      const activeRun = run
      const lookupStored = async (): Promise<AgentExternalToolResult | null> => {
        let stored: StoredExternalToolCall | null
        try {
          stored = await findStoredCall(activeRun, externalSpanId)
        } catch (error) {
          reportFailure(error, 'agent_orchestrator.external_tool_replay_lookup_failed', { runId: activeRun.id })
          return { ok: false, error: 'unavailable' }
        }
        return stored ? answerStored(stored, timeoutMs) : null
      }
      const call = (async (): Promise<AgentExternalToolResult> => {
        const known = await lookupStored()
        if (known) return known
        let rateLimit: ExternalToolRateLimitDecision
        try {
          rateLimit = await checkRateLimit(activeRun)
        } catch (error) {
          reportFailure(error, 'agent_orchestrator.external_tool_rate_limit_failed', { runId: activeRun.id })
          rateLimit = { allowed: false, reason: 'unavailable' }
        }
        if (!rateLimit.allowed) {
          logger.warn('External tool call refused by the run rate limit', {
            runId: activeRun.id,
            toolName: request.toolName,
            reason: rateLimit.reason,
          })
          const code = rateLimit.reason === 'rate_limited' ? 'RATE_LIMITED' : 'RATE_LIMIT_UNAVAILABLE'
          return refuse(activeRun, request, code, idempotencyKeyHash, null)
        }
        const principal = await resolvePrincipal(activeRun)
        if (!principal) return refuse(activeRun, request, 'agent_principal_missing', idempotencyKeyHash, null)
        const startedAtMs = now()
        let claim: 'claimed' | 'taken'
        try {
          claim = await claimCall({
            run: activeRun,
            externalSpanId,
            toolName: request.toolName,
            startedAt: new Date(startedAtMs),
            idempotencyKeyHash,
          })
        } catch (error) {
          reportFailure(error, 'agent_orchestrator.external_tool_claim_failed', { runId: activeRun.id })
          return { ok: false, error: 'unavailable' }
        }
        if (claim === 'taken') return (await lookupStored()) ?? { ok: false, error: 'call_in_progress' }
        return runCall({ run: activeRun, principal, tool, request, externalSpanId, idempotencyKeyHash }, startedAtMs)
      })().finally(() => {
        inFlight.delete(inFlightKey)
      })
      inFlight.set(inFlightKey, call)
      return withinBudget(call, timeoutMs, run, request.toolName)
    },
  }
}
