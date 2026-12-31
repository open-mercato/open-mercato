import { serializeExecutionResult } from './pending-action-client'
import { shouldIsolateModelFactoryTools, withModelFactoryToolScope } from './model-factory-context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { dynamicTool, type Tool } from 'ai'
import type { AwilixContainer } from 'awilix'
import type { ZodType } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AiAgentDefinition, AiAgentMutationPolicy } from './ai-agent-definition'
import type { AiChatRequestContext, AiUiPart } from './attachment-bridge-types'
import type { AiToolDefinition, McpToolContext } from './types'
import type {
  AiPendingActionExecutionResult,
  AiPendingActionStatus,
} from './pending-action-types'
import { getAgent, loadAgentRegistry } from './agent-registry'
import {
  checkAgentPolicy,
  resolveEffectiveMutationPolicy,
  type AgentPolicyDenyCode,
} from './agent-policy'
import { toolRegistry } from './tool-registry'
import { toSafeZodSchema } from './schema-utils'
import { createToolUiPartBuffer, mergeUiPartsIntoToolResult } from './tool-ui-parts'
import { prepareMutation } from './prepare-mutation'
import { resolveAgentRunMutationPolicyOverride } from './agent-channel-policy'
import {
  resolveMcpExposureConfig,
  resolveToolMutationMode,
  type McpMutationMode,
} from './mcp-exposure'
import { loadEffectiveMcpPolicyContext } from './mcp-tool-policies'
import type { AiPendingActionChannel } from './pending-action-types'
import type { ToolCallTiming, ToolCallTimings } from './loop-step-extraction'
import {
  buildRecordedToolFixture,
  emitRecordedToolFixture,
  resolveToolReplayDecision,
  withToolReplayContext,
} from './llm-adapters/tool-replay-context'
import { resolveLocalizedStagedToolInput } from './tool-input'
import { hasRequiredFeatures } from './auth'
import { createCitationLedger, type CitationLedger } from './citation-ledger'
import { CITE_SOURCES_TOOL_NAME, isCiteSourcesToolName, isCitingTool } from './citation-prompt'

const logger = createLogger('ai_assistant')

/**
 * Error thrown by `resolveAiAgentTools` (and downstream `runAiAgentText`) when
 * the agent-level policy check denies a request. Carries the structured deny
 * code so HTTP dispatchers can map it to a stable status and JSON body.
 */
export class AgentPolicyError extends Error {
  readonly code: AgentPolicyDenyCode

  constructor(code: AgentPolicyDenyCode, message: string) {
    super(message)
    this.name = 'AgentPolicyError'
    this.code = code
  }
}

export interface ResolveAiAgentToolsInput {
  agentId: string
  /**
   * Optional server-only ephemeral definition for trusted internal callers
   * (e.g. org-scoped DB-backed UI agents). Never accepted from HTTP payloads.
   */
  agentDefinition?: AiAgentDefinition
  authContext: AiChatRequestContext
  pageContext?: Record<string, unknown>
  attachmentIds?: string[]
  /**
   * Execution mode the caller intends to run the agent in. Defaults to
   * `'chat'` to preserve the existing chat dispatcher contract. Object-mode
   * callers (see `runAiAgentObject`) MUST pass `'object'` so the policy gate
   * can reject chat-only agents early with `execution_mode_not_supported`.
   */
  requestedExecutionMode?: 'chat' | 'object'
  /**
   * Optional tenant-scoped mutation-policy DOWNGRADE. When supplied, the
   * effective policy evaluated by `checkAgentPolicy` is the most restrictive
   * of `{ agent.mutationPolicy, mutationPolicyOverride }`. Escalation is
   * rejected at the route layer; this helper trusts callers to pass only
   * values produced by the override repository.
   */
  mutationPolicyOverride?: AiAgentMutationPolicy | null
  /**
   * DI container used by the `prepareMutation` tool-call wrapper (Step 5.6).
   * When present AND the agent's effective mutation policy is non-read-only,
   * `isMutation: true` tools are intercepted: the runtime creates an
   * `AiPendingAction` row and enqueues a `mutation-preview-card` UI part in
   * the returned {@link ResolvedAgentTools.uiPartQueue} instead of running the
   * tool's handler. When absent, mutation tools degrade-gracefully to the
   * pre-5.6 pass-through adapter — existing read-only agents are unaffected.
   */
  container?: AwilixContainer
  /**
   * Optional chat-turn correlation id used when hashing the
   * `AiPendingAction.idempotencyKey` so retries of the same mutation collapse
   * to a single row. The chat dispatcher supplies the AI SDK turn
   * id here; when omitted the hash falls back to `null` which still preserves
   * per-tenant/org uniqueness within the TTL window.
   */
  conversationId?: string | null
  /**
   * Surface the agent runs on behalf of. Defaults to `'agent'` (today's
   * behaviour). For `'mcp'` / `'tools-api'` the `mutationMode` decides the
   * effective policy via {@link resolveAgentRunMutationPolicyOverride} and
   * pending actions are stamped with the channel.
   */
  channel?: AiPendingActionChannel
  mutationMode?: McpMutationMode
  apiKeyId?: string | null
  correlationId?: string | null
  /**
   * Chat-path opt-in for grounded answer sources. When true and the agent
   * exposes `meta.cite_sources` next to at least one citing tool, a per-turn
   * citation ledger collects candidates. MCP, `/tools/execute` and object
   * mode leave it unset.
   */
  citations?: boolean
  resolveCitationActiveTools?: (agent: AiAgentDefinition) => readonly string[] | undefined
}

type CitationToolState = { ledger: CitationLedger | null }

/**
 * Queue of UI parts the mutation-preview wrapper accumulates during a turn.
 * The chat/object dispatcher flushes these on the next emission boundary
 * (spec §9 allows either direct streaming or this queue pattern — we ship the
 * queue in Step 5.6 and the chat dispatcher will drain it in Step 5.10 when
 * the `mutation-preview-card` component registers). BC: callers that ignore
 * the field are unaffected.
 */
export interface AiUiPartQueue {
  /** Pushed by the mutation wrapper; drained by the dispatcher in order. */
  enqueue: (part: AiUiPart) => void
  drain: () => AiUiPart[]
  size: () => number
}

function createAiUiPartQueue(): AiUiPartQueue {
  const buffer: AiUiPart[] = []
  return {
    enqueue: (part) => {
      buffer.push(part)
    },
    drain: () => {
      const snapshot = buffer.slice()
      buffer.length = 0
      return snapshot
    },
    size: () => buffer.length,
  }
}

export interface ResolvedAgentTools {
  agent: AiAgentDefinition
  tools: Record<string, Tool<unknown, unknown>>
  /**
   * Per-request UI-part queue the chat dispatcher drains between streamText
   * chunks (Step 5.10 contract). Always present; empty when no mutation-tool
   * calls fire during the turn.
   */
  uiPartQueue: AiUiPartQueue
  /**
   * Ids of the `AiPendingAction` rows created by the mutation wrapper during
   * the run, in call order. Empty when no mutation was queued.
   */
  pendingActionIds: string[]
  /**
   * Per-run start/end wall-clock timestamps (`Date.now()`) of every tool
   * execution, keyed by the AI SDK `toolCallId`. Filled as tools run; read by
   * `extractStepToolCalls` to compute `durationMs`. Calls without a
   * `toolCallId` are not recorded.
   */
  toolCallTimings: ToolCallTimings
  /**
   * Per-turn citation ledger. Set only when {@link citationsEnabled} is true.
   */
  citationLedger: CitationLedger | null
  /** True when `meta.cite_sources` is exposed to the model for this request. */
  citationsEnabled: boolean
}

function toPolicyAuthContext(ctx: AiChatRequestContext): {
  userFeatures: string[]
  isSuperAdmin: boolean
} {
  return {
    userFeatures: ctx.features,
    isSuperAdmin: ctx.isSuperAdmin,
  }
}

/**
 * Sanitize a dotted tool name (e.g. `search.hybrid_search`) into a format
 * accepted by all major LLM providers. OpenAI requires tool names to match
 * `^[a-zA-Z0-9_-]+$`; dots are replaced with double underscores (`__`).
 * Anthropic and Google accept both formats, so this is safe across providers.
 */
export function sanitizeToolNameForModel(name: string): string {
  return name.replace(/\./g, '__')
}

export function desanitizeToolNameForDisplay(name: string): string {
  return name.replace(/__/g, '.')
}

function formatToolResult(result: unknown): string {
  if (result === null || result === undefined) return 'No result returned'
  if (typeof result === 'string') return result
  if (typeof result === 'number' || typeof result === 'boolean') return String(result)
  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

interface ToolHandlerChannelContext {
  channel: AiPendingActionChannel
  mutationMode?: McpMutationMode
  apiKeyId: string | null
  correlationId: string | null
  sessionId?: string
}

function buildToolHandlerContext(
  ctx: AiChatRequestContext,
  container?: AwilixContainer,
  tool?: AiToolDefinition,
  channelContext?: ToolHandlerChannelContext,
): McpToolContext {
  return {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    ...(ctx.principalApiKeyId ? { principalApiKeyId: ctx.principalApiKeyId } : {}),
    ...(ctx.principalApiKeyId && ctx.apiKeyUserId ? { apiKeyUserId: ctx.apiKeyUserId } : {}),
    container: (container ?? undefined) as unknown as McpToolContext['container'],
    userFeatures: ctx.features,
    isSuperAdmin: ctx.isSuperAdmin,
    ...(tool ? { tool } : {}),
    ...(channelContext
      ? {
          channel: channelContext.channel,
          ...(channelContext.mutationMode ? { mutationMode: channelContext.mutationMode } : {}),
          apiKeyId: channelContext.apiKeyId,
          correlationId: channelContext.correlationId,
          ...(channelContext.sessionId ? { sessionId: channelContext.sessionId } : {}),
        }
      : {}),
  }
}

interface MutationInterceptorOptions {
  agent: AiAgentDefinition
  tool: AiToolDefinition
  container: AwilixContainer
  ctx: AiChatRequestContext
  mutationPolicyOverride: AiAgentMutationPolicy | null
  conversationId: string | null
  uiPartQueue: AiUiPartQueue
  channel: AiPendingActionChannel
  apiKeyId: string | null
  correlationId: string | null
  pendingActionIds: string[]
}

function formatPendingActionToolResult(
  agent: AiAgentDefinition,
  tool: AiToolDefinition,
  pendingActionId: string,
  expiresAt: Date,
  reused: boolean,
  status: AiPendingActionStatus,
  executionResult: AiPendingActionExecutionResult | null,
): string {
  // A reused `confirmed`/`executing` row means this exact mutation already
  // ran (or is running) under the same idempotency key — tell the model so
  // it does not resubmit, instead of always claiming a fresh approval is
  // pending (issue #7550).
  if (reused && (status === 'confirmed' || status === 'executing')) {
    const resultStatus = status === 'executing' ? 'executing' : 'already-executed'
    return formatToolResult({
      status: resultStatus,
      agentId: agent.id,
      toolName: tool.name,
      pendingActionId,
      alreadyApplied: resultStatus === 'already-executed',
      approvalCardShown: false,
      awaitingConfirmation: false,
      executionResult: serializeExecutionResult(executionResult),
      message:
        resultStatus === 'executing'
          ? `Mutation "${tool.name}" is ALREADY executing from a prior confirmed call. No approval card was shown and nothing awaits confirmation. Tell the user the change is already running — do NOT submit it again or say it awaits approval.`
          : `Mutation "${tool.name}" was ALREADY applied by a prior confirmed call (idempotency key reused). No approval card was shown and nothing awaits confirmation. Tell the user this change was already applied — do NOT say it was sent for approval or is waiting for confirmation. See executionResult for the prior outcome.`,
    })
  }
  return formatToolResult({
    status: 'pending-confirmation',
    agentId: agent.id,
    toolName: tool.name,
    pendingActionId,
    expiresAt: expiresAt.toISOString(),
    message: `Awaiting user confirmation for mutation "${tool.name}". The action will NOT run until the user approves it.`,
  })
}

/**
 * Per-call gating decision for the destructive-confirm-required policy.
 * Honors a static boolean OR a predicate evaluated against the actual
 * tool-call args, so a multi-operation tool (e.g.
 * `customers.manage_deal_comment` with `operation: 'create' | 'update'
 * | 'delete'`) can gate only its destructive branches without being
 * split into multiple tools.
 *
 * Fail-safe: mutating tools that omit `isDestructive` are treated as
 * destructive and require confirmation. Only tools that explicitly opt
 * into `isDestructive: false` (or a predicate returning `false`) run
 * directly under `destructive-confirm-required`.
 */
function resolveIsDestructive(
  isDestructive: boolean | ((input: unknown) => boolean) | undefined,
  args: unknown,
): boolean {
  if (typeof isDestructive === 'function') {
    try {
      return isDestructive(args) === true
    } catch {
      // If the predicate throws (e.g. unexpected input shape), default to
      // gating — fail-safe for destructive policy.
      return true
    }
  }
  return isDestructive !== false
}

function readExecuteToolCallId(options: { toolCallId?: unknown } | undefined): string | null {
  const toolCallId = options?.toolCallId
  return typeof toolCallId === 'string' && toolCallId.length > 0 ? toolCallId : null
}

function adaptToolToAiSdk(
  tool: AiToolDefinition,
  ctx: AiChatRequestContext,
  mutation: MutationInterceptorOptions | null,
  container: AwilixContainer | undefined,
  effectiveMutationPolicy: 'read-only' | 'confirm-required' | 'destructive-confirm-required' | undefined,
  toolCallTimings: Map<string, ToolCallTiming>,
  channelContext?: ToolHandlerChannelContext,
  citationState?: CitationToolState,
): Tool<unknown, unknown> {
  const takesCitations = isCitingTool(tool) || isCiteSourcesToolName(tool.name)
  const safeSchema = toSafeZodSchema(tool.inputSchema as ZodType)
  const handlerContext = buildToolHandlerContext(ctx, container, tool, channelContext)
  const runToolCall = async (args: unknown, toolCallId: string | null): Promise<string> => {
    const replayDecision = resolveToolReplayDecision({
      toolName: tool.name,
      args,
      isMutation: tool.isMutation === true,
      toolCallId,
      authorized: hasRequiredFeatures(tool.requiredFeatures, ctx.features, ctx.isSuperAdmin),
    })
    if (replayDecision.kind === 'replay') {
      const recordedError = replayDecision.fixture.error
      if (recordedError) {
        throw new Error(`Tool "${tool.name}" failed: ${recordedError.message}`)
      }
      return formatToolResult(replayDecision.fixture.output)
    }
    // Per-call gating decision. Under `destructive-confirm-required`,
    // tools with a predicate `isDestructive(args)` may flip per call —
    // e.g. comment delete gates while comment create runs direct.
    // On `mcp` / `tools-api` a non-null `mutation` means approval mode,
    // which never runs the handler directly, so every write is gated.
    const requiresApprovalNow = (() => {
      if (!mutation) return false
      if (mutation.channel !== 'agent') return true
      if (effectiveMutationPolicy === 'confirm-required') return true
      if (effectiveMutationPolicy === 'destructive-confirm-required') {
        return resolveIsDestructive(mutation.tool.isDestructive, args)
      }
      return false
    })()
    if (mutation && requiresApprovalNow) {
      try {
        const toolCallArgs =
          args && typeof args === 'object' && !Array.isArray(args)
            ? { ...(args as Record<string, unknown>) }
            : {}
        const stagedInput = await resolveLocalizedStagedToolInput(tool.inputSchema, toolCallArgs)
        if (!stagedInput.success) {
          throw new Error(stagedInput.error)
        }
        const { uiPart, pendingAction, reused } = await prepareMutation(
          {
            agent: mutation.agent,
            tool: mutation.tool,
            toolCallArgs: stagedInput.input,
            conversationId: mutation.conversationId,
            mutationPolicyOverride: mutation.mutationPolicyOverride,
            channel: mutation.channel,
            apiKeyId: mutation.apiKeyId,
            correlationId: mutation.correlationId,
          },
          {
            tenantId: mutation.ctx.tenantId,
            organizationId: mutation.ctx.organizationId,
            userId: mutation.ctx.userId,
            features: mutation.ctx.features,
            isSuperAdmin: mutation.ctx.isSuperAdmin,
            principalApiKeyId: mutation.ctx.principalApiKeyId,
            apiKeyUserId: mutation.ctx.apiKeyUserId,
            container: mutation.container,
          },
        )
        const isAlreadyHandled =
          reused &&
          (pendingAction.status === 'confirmed' || pendingAction.status === 'executing')
        if (!isAlreadyHandled) {
          mutation.uiPartQueue.enqueue(uiPart)
        }
        mutation.pendingActionIds.push(pendingAction.id)
        return formatPendingActionToolResult(
          mutation.agent,
          mutation.tool,
          pendingAction.id,
          pendingAction.expiresAt,
          reused,
          pendingAction.status,
          pendingAction.executionResult ?? null,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(
          `Tool "${tool.name}" could not be prepared for confirmation: ${message}`,
        )
      }
    }
    try {
      // Create a fresh container per tool call so the EM is never stale.
      const freshContainer = await createRequestContainer({ fresh: true })
      const uiPartBuffer = createToolUiPartBuffer()
      const citationStage = takesCitations ? citationState?.ledger?.forCall() ?? null : null
      const freshContext: McpToolContext = {
        ...handlerContext,
        container: freshContainer as unknown as McpToolContext['container'],
        uiParts: { enqueue: uiPartBuffer.enqueue },
        ...(citationStage ? { citationCandidates: citationStage.collector } : {}),
      }
      const { executeTool } = await import('./tool-executor')
      const execute = () => executeTool(tool.name, args, freshContext)
      let execResult: Awaited<ReturnType<typeof execute>>
      try {
        execResult = replayDecision.kind === 'record' && shouldIsolateModelFactoryTools()
          ? await withToolReplayContext({ mode: 'record', sink: () => undefined }, () => withModelFactoryToolScope(execute))
          : await execute()
      } catch (error) {
        citationStage?.discard()
        throw error
      } finally {
        await freshContainer.dispose?.()
      }
      if (!execResult.success) {
        citationStage?.discard()
        throw new Error(execResult.error || 'Tool execution failed')
      }
      citationStage?.commit()
      const output = mergeUiPartsIntoToolResult(execResult.result, uiPartBuffer.drain())
      if (replayDecision.kind === 'record') {
        emitRecordedToolFixture(replayDecision.sink, buildRecordedToolFixture(replayDecision.call, { output }))
      }
      return formatToolResult(output)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (replayDecision.kind === 'record') {
        emitRecordedToolFixture(replayDecision.sink, buildRecordedToolFixture(replayDecision.call, { error: message }))
      }
      throw new Error(`Tool "${tool.name}" failed: ${message}`)
    }
  }
  return dynamicTool({
    description: tool.description,
    inputSchema: safeSchema,
    execute: async (args: unknown, options?: { toolCallId?: unknown }) => {
      const toolCallId = readExecuteToolCallId(options)
      if (!toolCallId) return runToolCall(args, null)
      const timing: ToolCallTiming = { startedAt: Date.now() }
      toolCallTimings.set(toolCallId, timing)
      try {
        return await runToolCall(args, toolCallId)
      } finally {
        timing.endedAt = Date.now()
      }
    },
  })
}

/**
 * Resolves the agent's whitelisted tools into an AI SDK `tools` map, enforcing
 * the same policy gate as the HTTP dispatcher. Throws {@link AgentPolicyError}
 * on agent-level deny; tool-level denies are skipped with a logger warning
 * because the agent author whitelisted a tool the caller is not currently
 * permitted to execute (deterministic non-failure — the remaining tools still
 * reach the model).
 */
export async function resolveAiAgentTools(
  input: ResolveAiAgentToolsInput,
): Promise<ResolvedAgentTools> {
  await loadAgentRegistry()
  // The agent registry alone is not enough: the policy gate below resolves
  // every allowlisted name against the TOOL registry, and rejects what it
  // cannot find as `tool_unknown`. Loading it here — rather than in the half
  // dozen entry points that happened to remember — is what makes an agent's
  // allowlist mean the same thing on every path.
  try {
    const { ensureModuleToolsLoaded } = await import('./tool-loader')
    await ensureModuleToolsLoaded()
  } catch (error) {
    // A registry that failed to load leaves the agent toolless, which the
    // caller already handles; it must not take the whole turn down.
    logger.error('Could not load module tools; agent will resolve to its known tools only', {
      agentId: input.agentId,
      err: error,
    })
  }

  const policyAuth = toPolicyAuthContext(input.authContext)
  const channel = input.channel ?? 'agent'
  const mutationPolicyOverride = resolveAgentRunMutationPolicyOverride({
    channel,
    mutationMode: input.mutationMode,
    declaredPolicy: (input.agentDefinition ?? getAgent(input.agentId))?.mutationPolicy,
    tenantOverride: input.mutationPolicyOverride,
    canQueueMutations: typeof input.container !== 'undefined',
  })
  const agentDecision = checkAgentPolicy({
    agentId: input.agentId,
    agentDefinition: input.agentDefinition,
    authContext: policyAuth,
    requestedExecutionMode: input.requestedExecutionMode ?? 'chat',
    mutationPolicyOverride,
  })
  if (!agentDecision.ok) {
    throw new AgentPolicyError(agentDecision.code, agentDecision.message)
  }

  const { agent } = agentDecision
  const tools: Record<string, Tool<unknown, unknown>> = {}
  const uiPartQueue = createAiUiPartQueue()
  const pendingActionIds: string[] = []
  const toolCallTimings = new Map<string, ToolCallTiming>()
  const citationState: CitationToolState = { ledger: null }
  const citationActiveTools = input.resolveCitationActiveTools?.(agent)?.map(sanitizeToolNameForModel)
  const isCitationToolActive = (toolName: string) =>
    citationActiveTools === undefined || citationActiveTools.includes(sanitizeToolNameForModel(toolName))
  let hasCitingTool = false
  let deferredCiteTool: AiToolDefinition | null = null
  const effectiveMutationPolicy = resolveEffectiveMutationPolicy(
    agent.mutationPolicy,
    mutationPolicyOverride,
    agent.id,
  )
  const canInterceptMutations =
    effectiveMutationPolicy !== 'read-only' && typeof input.container !== 'undefined'
  const externalChannelLivePolicy =
    channel !== 'agent' && canInterceptMutations && input.container
      ? await loadEffectiveMcpPolicyContext(input.container, {
          tenantId: input.authContext.tenantId,
          organizationId: input.authContext.organizationId,
          envConfig: resolveMcpExposureConfig(process.env, {}),
          bypassCache: true,
        })
      : null

  for (const toolName of agent.allowedTools) {
    const toolDecision = checkAgentPolicy({
      agentId: input.agentId,
      agentDefinition: input.agentDefinition,
      authContext: policyAuth,
      toolName,
      mutationPolicyOverride,
    })
    if (!toolDecision.ok) {
      logger.warn('Skipping tool for agent', { toolName, agentId: agent.id, reason: toolDecision.message })
      continue
    }

    const record = (toolDecision.tool ?? toolRegistry.getTool(toolName)) as
      | AiToolDefinition
      | undefined
    if (!record) {
      logger.warn('Tool vanished from registry between policy checks; skipping', { toolName })
      continue
    }
    if (toolName === CITE_SOURCES_TOOL_NAME) {
      deferredCiteTool = record
      continue
    }

    if (
      channel !== 'agent' &&
      record.isMutation === true &&
      canInterceptMutations &&
      externalChannelLivePolicy
    ) {
      const resolved = resolveToolMutationMode(record, externalChannelLivePolicy.policy)
      if (!externalChannelLivePolicy.ok || resolved?.effective === 'deny') {
        logger.warn('Skipping inner mutation tool denied by MCP per-tool policy', {
          toolName,
          agentId: agent.id,
          channel,
        })
        continue
      }
    }

    try {
      // For any mutation tool whose policy isn't read-only, prepare the
      // interceptor options once. The actual gate-vs-run-direct decision
      // happens at call time inside `adaptToolToAiSdk` because under
      // `destructive-confirm-required` `isDestructive` may be a predicate
      // evaluated against the per-call args (e.g. a multi-operation
      // tool with `operation: 'create' | 'update' | 'delete'` gates only
      // the destructive branch).
      const mutationOptions: MutationInterceptorOptions | null =
        record.isMutation === true && canInterceptMutations && input.container
          ? {
              agent,
              tool: record,
              container: input.container,
              ctx: input.authContext,
              mutationPolicyOverride,
              conversationId: input.conversationId ?? null,
              uiPartQueue,
              channel,
              apiKeyId: input.apiKeyId ?? null,
              correlationId: input.correlationId ?? null,
              pendingActionIds,
            }
          : null
      // Sanitize tool name for model API compatibility: OpenAI requires
      // names matching ^[a-zA-Z0-9_-]+$ (no dots). Replace dots with
      // double underscores so `search.hybrid_search` becomes
      // `search__hybrid_search`. The AI SDK uses the record key as the
      // tool name sent to the model; the original dotted name stays on
      // the `tool` object for logging and prepareMutation hashing.
      const modelSafeToolName = sanitizeToolNameForModel(toolName)
      const sessionId =
        typeof input.conversationId === 'string' && input.conversationId.length > 0
          ? input.conversationId
          : undefined
      tools[modelSafeToolName] = adaptToolToAiSdk(
        record,
        input.authContext,
        mutationOptions,
        input.container,
        effectiveMutationPolicy,
        toolCallTimings,
        {
          channel,
          mutationMode: input.mutationMode,
          apiKeyId: input.apiKeyId ?? null,
          correlationId: input.correlationId ?? null,
          sessionId,
        },
        citationState,
      )
      if (isCitingTool(record) && isCitationToolActive(toolName)) hasCitingTool = true
    } catch (error) {
      logger.error('Failed to adapt tool for agent', { toolName, agentId: agent.id, err: error })
    }
  }

  const citationsEnabled =
    input.citations === true &&
    channel === 'agent' &&
    agent.citations?.enabled !== false &&
    hasCitingTool &&
    deferredCiteTool !== null &&
    isCitationToolActive(CITE_SOURCES_TOOL_NAME)
  if (citationsEnabled && deferredCiteTool) {
    citationState.ledger = createCitationLedger()
    const sessionId =
      typeof input.conversationId === 'string' && input.conversationId.length > 0
        ? input.conversationId
        : undefined
    tools[sanitizeToolNameForModel(CITE_SOURCES_TOOL_NAME)] = adaptToolToAiSdk(
      deferredCiteTool,
      input.authContext,
      null,
      input.container,
      effectiveMutationPolicy,
      toolCallTimings,
      {
        channel,
        mutationMode: input.mutationMode,
        apiKeyId: input.apiKeyId ?? null,
        correlationId: input.correlationId ?? null,
        sessionId,
      },
      citationState,
    )
  }

  return {
    agent,
    tools,
    uiPartQueue,
    pendingActionIds,
    toolCallTimings,
    citationLedger: citationState.ledger,
    citationsEnabled,
  }
}
