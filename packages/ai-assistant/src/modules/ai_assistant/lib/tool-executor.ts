import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { resolveTranslations, withRequestLocale } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withAuditCorrelation } from '@open-mercato/shared/lib/commands/auditCorrelationScope'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  AiToolDefinition,
  AiToolExternalScope,
  McpToolContext,
  McpToolDefinition,
  ToolExecutionResult,
} from './types'
import { getToolRegistry } from './tool-registry'
import { hasRequiredFeatures } from './auth'
import { parseLocalizedToolInput } from './tool-input'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isMutationTool } from './mcp-audit'
import { isRefusedInApprovalMode, type McpMutationMode } from './mcp-exposure'
import { AiMutationPreparationError, prepareRawToolMutation, RawToolPreviewRefusal } from './prepare-mutation'
import { isAgentToolError } from './agent-tool-error'
import { checkAgentToolRateLimit } from './agent-tool-rate-limit'
import { isExternalRuntimeExposed, readExternalSubjectArg } from './external-runtime-exposure'

const logger = createLogger('ai_assistant')

export type ToolExecutionChannel = 'agent' | 'mcp' | 'tools-api' | 'external-runtime'

export type ToolExecutionRequester = {
  userId: string | null
  apiKeyId: string | null
}

export type ExecuteToolOptions = {
  channel?: ToolExecutionChannel
  mutationMode?: McpMutationMode
  /** Untrusted namespaced MCP metadata. Validated before the write gate. */
  effectId?: unknown
  requester?: ToolExecutionRequester
  correlationId?: string | null
  /**
   * Server-built scope for the `external-runtime` channel. Callers MUST fill it
   * from server state only (the stored run), never from request data.
   */
  externalScope?: AiToolExternalScope
  /**
   * True when the operator configured `direct` mutation mode explicitly (from
   * `resolveMcpExposureConfig`). Writes on the `external-runtime` channel run
   * only when this is true and `mutationMode` is `direct`.
   */
  explicitDirectMode?: boolean
  validationLocale?: Locale
}

export const PENDING_ACTION_APPROVAL_PATH_PREFIX = '/backend/config/ai-assistant/pending-actions/'

function buildMutationRequiresApprovalResult(toolName: string): ToolExecutionResult {
  return {
    success: false,
    error: `Tool "${toolName}" is a mutation and cannot run directly on this channel (mutation mode requires approval or denies mutations)`,
    errorCode: 'MUTATION_REQUIRES_APPROVAL',
  }
}

function buildRefusedInApprovalModeResult(toolName: string): ToolExecutionResult {
  return {
    success: false,
    error: `Tool "${toolName}" is not available in approval mode: an approved execution cannot reproduce it, so it is refused on this channel while OM_MCP_MUTATION_MODE=approval`,
    errorCode: 'MUTATION_REQUIRES_APPROVAL',
  }
}

function buildNotExposedResult(toolName: string): ToolExecutionResult {
  return {
    success: false,
    error: `Tool "${toolName}" is not exposed to external agent runtimes`,
    errorCode: 'NOT_EXPOSED',
  }
}

function buildSubjectMismatchResult(toolName: string, reason: string): ToolExecutionResult {
  return {
    success: false,
    error: `Tool "${toolName}" refused: ${reason}`,
    errorCode: 'SUBJECT_MISMATCH',
  }
}

function buildMutationNotAllowedResult(toolName: string, reason: string): ToolExecutionResult {
  return {
    success: false,
    error: `Tool "${toolName}" cannot run on the external-runtime channel: ${reason}`,
    errorCode: 'MUTATION_NOT_ALLOWED',
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toArgsRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

async function queueMutationForApproval(
  tool: AiToolDefinition,
  parsedInput: unknown,
  context: McpToolContext,
  channel: 'mcp' | 'tools-api',
  options: ExecuteToolOptions,
): Promise<ToolExecutionResult> {
  try {
    const { pendingAction, summary, replayed } = await prepareRawToolMutation(
      {
        tool,
        toolCallArgs: toArgsRecord(parsedInput),
        ...(typeof options.effectId === 'string' ? { effectId: options.effectId } : {}),
        channel,
        requesterUserId: options.requester?.userId ?? null,
        apiKeyId: options.requester?.apiKeyId ?? null,
        correlationId: options.correlationId ?? null,
      },
      { ...context, tool },
    )
    const pendingActionId = pendingAction.id
    const expiresAt = pendingAction.expiresAt.toISOString()
    const recovered = replayed && (pendingAction.status !== 'pending' || Date.parse(expiresAt) <= Date.now())
    return {
      success: true,
      pendingApproval: { pendingActionId, expiresAt, ...(recovered ? { recovered: true } : {}) },
      result: {
        status: recovered ? (pendingAction.status === 'pending' ? 'expired' : pendingAction.status) : 'pending_approval',
        ...(replayed ? { replayed: true } : {}),
        pendingActionId,
        expiresAt,
        approvalPath: `${PENDING_ACTION_APPROVAL_PATH_PREFIX}${pendingActionId}`,
        summary,
      },
    }
  } catch (error) {
    if (error instanceof RawToolPreviewRefusal) {
      return { success: false, error: error.message, errorCode: 'EXECUTION_ERROR' }
    }
    if (error instanceof AiMutationPreparationError && error.code === 'requester_unresolved') {
      return {
        success: false,
        error: `Tool "${tool.name}" is a mutation that requires approval, but no requesting user could be resolved for this call`,
        errorCode: 'MUTATION_REQUESTER_UNRESOLVED',
      }
    }
    logger.error('Error queueing mutation for approval', { toolName: tool.name, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.raw_tool_pending_action_failed',
      attributes: { toolName: tool.name, channel },
    })
    return {
      success: false,
      error: `Tool "${tool.name}" could not be queued for approval`,
      errorCode: 'EXECUTION_ERROR',
    }
  }
}

type SubjectPinResult = { ok: true; input: unknown } | { ok: false; result: ToolExecutionResult }

function pinExternalSubject(
  tool: McpToolDefinition,
  input: unknown,
  externalScope: AiToolExternalScope | undefined,
): SubjectPinResult {
  const subjectArg = readExternalSubjectArg(tool)
  if (subjectArg === null) return { ok: true, input }
  const subject = externalScope?.subject
  const subjectId = subject?.id
  if (typeof subjectId !== 'string' || subjectId.length === 0) {
    return { ok: false, result: buildSubjectMismatchResult(tool.name, 'the call has no subject record in scope') }
  }
  const subjectEntityType = (tool as AiToolDefinition).external?.subjectEntityType
  if (subjectEntityType !== undefined && subject?.entityType !== subjectEntityType) {
    return { ok: false, result: buildSubjectMismatchResult(tool.name, 'the subject entity type does not match the tool') }
  }
  if (input !== undefined && input !== null && !isPlainRecord(input)) {
    return { ok: false, result: buildSubjectMismatchResult(tool.name, 'arguments must be an object') }
  }
  const args = isPlainRecord(input) ? input : {}
  const supplied = args[subjectArg]
  if (supplied === undefined || supplied === null) {
    return { ok: true, input: { ...args, [subjectArg]: subjectId } }
  }
  if (supplied !== subjectId) {
    return {
      ok: false,
      result: buildSubjectMismatchResult(tool.name, `argument "${subjectArg}" does not match the conversation subject`),
    }
  }
  return { ok: true, input: args }
}

function resolvesDestructive(tool: AiToolDefinition, parsedInput: unknown): boolean {
  const flag = tool.isDestructive
  if (typeof flag !== 'function') return flag === true
  try {
    return flag(parsedInput) === true
  } catch (error) {
    logger.warn('isDestructive predicate threw; treating the call as destructive', { toolName: tool.name, err: error })
    return true
  }
}

function resolveExternalRuntimeWriteGate(
  tool: AiToolDefinition,
  parsedInput: unknown,
  options: ExecuteToolOptions,
): ToolExecutionResult | null {
  if (resolvesDestructive(tool, parsedInput)) {
    return buildMutationNotAllowedResult(tool.name, 'destructive tools are never callable')
  }
  if (!isMutationTool(tool)) return null
  if (tool.external?.allowMutation !== true) {
    return buildMutationNotAllowedResult(tool.name, 'the tool does not opt into external writes')
  }
  const mutationMode = options.mutationMode ?? 'deny'
  if (mutationMode !== 'direct' || options.explicitDirectMode !== true) {
    return buildMutationRequiresApprovalResult(tool.name)
  }
  return null
}

async function resolveMutationGate(
  tool: AiToolDefinition,
  parsedInput: unknown,
  context: McpToolContext,
  options: ExecuteToolOptions,
): Promise<ToolExecutionResult | null> {
  const channel = options.channel ?? 'agent'
  if (channel === 'agent' || channel === 'external-runtime') return null
  const mutationMode = options.mutationMode ?? 'deny'
  if (tool.mcp?.explicitDirectOnly && (mutationMode !== 'direct' || options.explicitDirectMode !== true)) {
    return buildMutationRequiresApprovalResult(tool.name)
  }
  if (options.effectId !== undefined) {
    if (typeof options.effectId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(options.effectId)) {
      const { translate } = await resolveTranslations()
      return {
        success: false,
        errorCode: 'VALIDATION_ERROR',
        error: translate('ai_assistant.errors.invalidEffectId', 'Invalid MCP effect ID.'),
      }
    }
    // Never silently downgrade a replayable request to an immediate write.
    if (mutationMode !== 'approval') return buildMutationRequiresApprovalResult(tool.name)
  }
  if (mutationMode === 'direct') return null
  if (mutationMode === 'approval') {
    if (isRefusedInApprovalMode(tool, mutationMode)) return buildRefusedInApprovalModeResult(tool.name)
    return queueMutationForApproval(tool, parsedInput, context, channel, options)
  }
  return buildMutationRequiresApprovalResult(tool.name)
}

async function enforceExpensiveToolRateLimit(
  tool: McpToolDefinition,
  context: McpToolContext,
  options: ExecuteToolOptions,
): Promise<ToolExecutionResult | null> {
  if (!(tool as AiToolDefinition).agentRef && tool.name !== 'search' && tool.name !== 'execute') return null
  if (options.channel !== 'mcp' && options.channel !== 'tools-api' && options.channel !== 'external-runtime') return null
  const decision = await checkAgentToolRateLimit(context.container, {
    tenantId: context.tenantId,
    userId: options.requester?.userId ?? context.userId,
    apiKeyId: options.requester?.apiKeyId ?? null,
  })
  if (decision.allowed) return null
  if (decision.reason === 'rate_limited') {
    logger.warn('Tool call rate limited', { toolName: tool.name, channel: options.channel })
    return {
      success: false,
      error: `Tool "${tool.name}" was rate limited: too many resource-intensive tool calls, retry in ${decision.retryAfterSeconds}s`,
      errorCode: 'RATE_LIMITED',
      retryAfterSeconds: decision.retryAfterSeconds,
    }
  }
  logger.warn('Tool call refused: rate limiter unavailable', { toolName: tool.name, channel: options.channel })
  return {
    success: false,
    error: `Tool "${tool.name}" cannot run: the rate limiter is unavailable`,
    errorCode: 'RATE_LIMIT_UNAVAILABLE',
  }
}

function normalizeCorrelationValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function firstNormalizedCorrelationValue(...values: unknown[]): string | null {
  for (const value of values) {
    const normalized = normalizeCorrelationValue(value)
    if (normalized) return normalized
  }
  return null
}

function buildAmbientCorrelation(
  context: McpToolContext,
  options: ExecuteToolOptions,
): Record<string, string> {
  const correlationId = firstNormalizedCorrelationValue(
    options.correlationId,
    context.correlationId,
    context.auditCorrelation?.correlationId,
  )
  const apiKeyId = firstNormalizedCorrelationValue(
    options.requester?.apiKeyId,
    context.apiKeyId,
    context.auditCorrelation?.apiKeyId,
  )
  const requestedByUserId = firstNormalizedCorrelationValue(
    options.requester?.userId,
    context.requesterUserId,
    context.auditCorrelation?.requestedByUserId,
  )
  const channel = firstNormalizedCorrelationValue(
    options.channel,
    context.channel,
  )
  const pendingActionId = firstNormalizedCorrelationValue(
    context.approvedPendingActionId,
    context.auditCorrelation?.pendingActionId,
  )

  const ambientCorrelation: Record<string, string> = {}
  if (correlationId) ambientCorrelation.correlationId = correlationId
  if (apiKeyId) ambientCorrelation.apiKeyId = apiKeyId
  if (pendingActionId) ambientCorrelation.pendingActionId = pendingActionId
  if (requestedByUserId) ambientCorrelation.requestedByUserId = requestedByUserId
  if (channel) ambientCorrelation.channel = channel
  return ambientCorrelation
}

function buildHandlerContext(
  context: McpToolContext,
  tool: McpToolDefinition,
  options: ExecuteToolOptions,
): McpToolContext {
  const handlerContext: McpToolContext = { ...context, tool }
  if (options.channel) handlerContext.channel = options.channel
  if (options.mutationMode) handlerContext.mutationMode = options.mutationMode
  if (options.correlationId) handlerContext.correlationId = options.correlationId
  if (options.requester && options.requester.apiKeyId) handlerContext.apiKeyId = options.requester.apiKeyId
  if (options.requester && options.requester.userId) handlerContext.requesterUserId = options.requester.userId
  if (options.channel === 'external-runtime') {
    if (options.externalScope) handlerContext.externalScope = options.externalScope
    else delete handlerContext.externalScope
  }
  return handlerContext
}

/**
 * Execute a tool with full context and ACL checks.
 */
export async function executeTool(
  toolName: string,
  input: unknown,
  context: McpToolContext,
  options: ExecuteToolOptions = {}
): Promise<ToolExecutionResult> {
  const run = () => executeInRequest(toolName, input, context, options)
  return options.validationLocale ? withRequestLocale(options.validationLocale, run) : run()
}

async function executeInRequest(
  toolName: string,
  input: unknown,
  context: McpToolContext,
  options: ExecuteToolOptions,
): Promise<ToolExecutionResult> {
  const registry = getToolRegistry()
  const tool = registry.getTool(toolName)

  if (!tool) {
    return {
      success: false,
      error: `Tool "${toolName}" not found`,
      errorCode: 'NOT_FOUND',
    }
  }

  const isExternalRuntime = options.channel === 'external-runtime'
  if (isExternalRuntime && !isExternalRuntimeExposed(tool)) {
    return buildNotExposedResult(toolName)
  }

  // ACL check
  if (tool.requiredFeatures?.length) {
    const rbacService = context.container.resolve<RbacService>('rbacService')
    const hasAccess = hasRequiredFeatures(
      tool.requiredFeatures,
      context.userFeatures,
      context.isSuperAdmin,
      rbacService
    )

    if (!hasAccess) {
      return {
        success: false,
        error: `Insufficient permissions for tool "${toolName}". Required: ${tool.requiredFeatures.join(', ')}`,
        errorCode: 'UNAUTHORIZED',
      }
    }
  }

  let effectiveInput = input
  if (isExternalRuntime) {
    const pin = pinExternalSubject(tool, input, options.externalScope)
    if (!pin.ok) return pin.result
    effectiveInput = pin.input
  }

  const parseResult = await parseLocalizedToolInput(tool.inputSchema, effectiveInput, options.validationLocale)
  if (!parseResult.success) {
    return {
      success: false,
      error: parseResult.error,
      errorCode: 'VALIDATION_ERROR',
    }
  }

  if (isExternalRuntime) {
    const writeGateResult = resolveExternalRuntimeWriteGate(tool as AiToolDefinition, parseResult.data, options)
    if (writeGateResult) return writeGateResult
  } else if (isMutationTool(tool)) {
    const gateResult = await resolveMutationGate(tool as AiToolDefinition, parseResult.data, context, options)
    if (gateResult) return gateResult
  }

  const rateLimitResult = await enforceExpensiveToolRateLimit(tool, context, options)
  if (rateLimitResult) return rateLimitResult

  // Execute tool. Attach `tool` to the context so handlers that build an
  // `AiToolExecutionContext` (e.g. via `createAiApiOperationRunner`) keep their
  // route-gate coverage check working.
  const ambientCorrelation = buildAmbientCorrelation(context, options)
  const handlerContext = buildHandlerContext(context, tool, options)
  try {
    const runHandler = () => tool.handler(parseResult.data, handlerContext)
    const result =
      Object.keys(ambientCorrelation).length > 0
        ? await withAuditCorrelation(ambientCorrelation, runHandler)
        : await runHandler()
    return { success: true, result }
  } catch (error) {
    if (isAgentToolError(error)) {
      logger.warn('Tool call refused', { toolName, code: error.code, denyCode: error.denyCode })
      return {
        success: false,
        error: error.code === 'AGENT_POLICY_DENIED'
          ? `Tool "${toolName}" was denied by the agent policy (${error.denyCode ?? 'agent_policy_denied'})`
          : `Tool "${toolName}" cannot run: its agent is not available`,
        errorCode: error.code,
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    logger.error('Error executing tool', { toolName, err: error })
    return {
      success: false,
      error: message,
      errorCode: 'EXECUTION_ERROR',
    }
  }
}

export type PendingApprovalMcpResponse = {
  content: Array<{ type: 'text'; text: string }>
  structuredContent: Record<string, unknown>
  isError: false
}

export function buildPendingApprovalMcpResponse(result: ToolExecutionResult): PendingApprovalMcpResponse {
  const structuredContent = toArgsRecord(result.result)
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
    isError: false,
  }
}
