import { createLogger } from '@open-mercato/shared/lib/logger'
import type { McpToolContext, ToolExecutionResult } from './types'
import { getToolRegistry } from './tool-registry'
import { hasRequiredFeatures } from './auth'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

const logger = createLogger('ai_assistant')

/**
 * Strip empty strings from object values so LLM-generated `""` for optional
 * fields becomes `undefined` (passes `.optional()` Zod validators).
 */
function sanitizeEmptyStrings(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim() === '') continue
    result[key] = value
  }
<<<<<<< HEAD
  return result
=======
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
    const { pendingAction, summary } = await prepareRawToolMutation(
      {
        tool,
        toolCallArgs: toArgsRecord(parsedInput),
        channel,
        requesterUserId: options.requester?.userId ?? null,
        apiKeyId: options.requester?.apiKeyId ?? null,
        correlationId: options.correlationId ?? null,
      },
      { ...context, tool },
    )
    const pendingActionId = pendingAction.id
    const expiresAt = pendingAction.expiresAt.toISOString()
    return {
      success: true,
      pendingApproval: { pendingActionId, expiresAt },
      result: {
        status: 'pending_approval',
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
  const mutationMode = options.mutationMode ?? 'direct'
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
>>>>>>> 1d1e83b410 (fix(ai_assistant): enforce Code Mode sandbox output limits and per-user/tenant slots (#13896) (#14243))
}

/**
 * Execute a tool with full context and ACL checks.
 */
export async function executeTool(
  toolName: string,
  input: unknown,
  context: McpToolContext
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

  // LLMs often send empty strings for optional fields (e.g., `personId: ""`).
  // Strip empty strings to `undefined` before Zod parsing so `.uuid().optional()`
  // fields pass validation when the model meant "omit this field".
  const sanitizedInput = sanitizeEmptyStrings(input)

  // Input validation
  const parseResult = tool.inputSchema.safeParse(sanitizedInput)
  if (!parseResult.success) {
    // Use any cast for Zod v4 compatibility
    const issues = (parseResult.error as any).issues ?? []
    const errorMessages = issues
      .map((issue: { path: PropertyKey[]; message: string }) =>
        `${issue.path.join('.')}: ${issue.message}`
      )
      .join('; ')
    return {
      success: false,
      error: `Invalid input: ${errorMessages || 'Validation failed'}`,
      errorCode: 'VALIDATION_ERROR',
    }
  }

  // Execute tool. Attach `tool` to the context so handlers that build an
  // `AiToolExecutionContext` (e.g. via `createAiApiOperationRunner`) keep their
  // route-gate coverage check working.
  const handlerContext: McpToolContext = { ...context, tool }
  try {
    const result = await tool.handler(parseResult.data, handlerContext)
    return { success: true, result }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('Error executing tool', { toolName, err: error })
    return {
      success: false,
      error: message,
      errorCode: 'EXECUTION_ERROR',
    }
  }
}
