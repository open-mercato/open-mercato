import type { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { AiCitationCandidateCollector } from './citations'
export type McpMutationMode = 'direct' | 'deny' | 'approval'

/**
 * Execution context for MCP tool calls.
 * Includes tenant/org scope, user info, and DI container.
 */
export interface McpToolContext {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  container: AwilixContainer
  userFeatures: string[]
  isSuperAdmin: boolean
  /** API key secret for authenticating HTTP requests to internal APIs */
  apiKeySecret?: string
  /** Key whose ACL produced userFeatures, including for session-token calls. */
  principalApiKeyId?: string
  /** Verified user a session-bound principalApiKeyId acts for. */
  apiKeyUserId?: string
  /** Session token for memory layer (deduplication of search/GET calls) */
  sessionId?: string
  /** Pending action that the operator explicitly confirmed before this handler invocation. */
  approvedPendingActionId?: string
  /**
   * Back-reference to the tool definition the handler is executing. Populated
   * by the runtime (`tool-executor`, `pending-action-executor`, the agent-tools
   * dispatcher, and the test runner) so handlers can construct an
   * `AiToolExecutionContext` for `createAiApiOperationRunner` without losing
   * `requiredFeatures` coverage at the route gate.
   */
  tool?: AiToolDefinition
  /**
   * Record versions captured when the operator previewed the pending action,
   * keyed by the exact record id the preview loaded. Values are the tool's
   * own version tokens (`updated_at` ISO timestamps for CRUD-backed records).
   * Set only by the pending-action executor.
   * Mutation tools pass them to `createAiApiOperationRunner().run({ expectedUpdatedAt })`
   * (see `expectedRecordVersionFor`) so a record changed after the preview is
   * refused with a conflict instead of being overwritten.
   */
  expectedRecordVersions?: Readonly<Record<string, string>>
  /**
   * Set when the handler runs on behalf of a confirmed pending action so the
   * write can be correlated with the original request and its requester.
   */
  auditCorrelation?: McpToolAuditCorrelation
  /**
   * Surface the call arrived on, populated by `executeTool` from its options.
   * Absent means the in-process agent channel.
   */
  channel?: 'agent' | 'mcp' | 'tools-api' | 'external-runtime'
  /**
   * Server-built scope of an `external-runtime` call: the orchestrator run and
   * the record the conversation is about. Set by `executeTool` from its options;
   * callers MUST fill it from server state only, never from tool arguments.
   */
  externalScope?: AiToolExternalScope
  /** Server mutation mode for the `mcp` / `tools-api` channels. */
  mutationMode?: McpMutationMode
  /** API key that authenticated the call, when the caller used one. */
  apiKeyId?: string | null
  /**
   * User the call is attributed to, populated by `executeTool` from its
   * requester: the key owner for API-key callers, else the session user.
   */
  requesterUserId?: string | null
  /** Correlation id shared by the call's audit row and any run it starts. */
  correlationId?: string | null
  /**
   * Aborted when the caller of this tool call goes away (HTTP client
   * disconnect on `/tools/execute`, MCP connection close). Handlers that start
   * long-running work (agent runs) SHOULD forward it so the work is cancelled.
   */
  abortSignal?: AbortSignal
  /**
   * Per-call UI-part collector. Set by the in-process agent dispatcher for each
   * tool call (never shared across calls); the parts a handler enqueues travel
   * in the tool output's `uiParts` envelope. Undefined on MCP and
   * `/tools/execute`, so handlers MUST use optional chaining.
   */
  uiParts?: AiToolUiPartCollector
  /**
   * Per-call citation candidate collector. Set by the in-process chat
   * dispatcher only for tools that opted into grounded sources; candidates a
   * handler registers (through `emitCitations`) are staged per call and
   * committed to the turn ledger when the call succeeds. Undefined on MCP,
   * `/tools/execute` and object mode.
   */
  citationCandidates?: AiCitationCandidateCollector
}

/**
 * UI part a tool handler emits. `payload` is what the chat client renders;
 * `props` is accepted as an alias for parity with `AiUiPart`.
 */
export interface AiToolUiPartInput {
  componentId: string
  payload?: unknown
  props?: Record<string, unknown>
}

export interface AiToolEmittedUiPart {
  componentId: string
  payload?: unknown
}

export interface AiToolUiPartCollector {
  enqueue: (part: AiToolUiPartInput) => void
}

export interface McpToolAuditCorrelation {
  correlationId: string | null
  apiKeyId: string | null
  pendingActionId: string
  requestedByUserId: string
}

/**
 * Tool definition that modules register.
 */
export interface McpToolDefinition<TInput = unknown, TOutput = unknown> {
  /** Unique tool identifier (e.g., 'customers.search', 'sales.createOrder') */
  name: string
  /** Human-readable description for the MCP client */
  description: string
  /** Zod schema for input validation */
  inputSchema: z.ZodType<TInput>
  /** Required features to execute this tool */
  requiredFeatures?: string[]
  /** The actual handler function */
  handler: (input: TInput, context: McpToolContext) => Promise<TOutput>
}

/**
 * Per-record batch-diff descriptor returned by `loadBeforeRecords` on a bulk
 * mutation tool (Step 5.6 `prepareMutation`). Shape is a strict prefix of the
 * stored `AiPendingActionRecordDiff` — `prepareMutation` fills in the per-field
 * diff itself after matching the patch payload from `toolCallArgs.records[]`.
 */
export interface AiToolLoadBeforeRecord {
  recordId: string
  entityType: string
  label: string
  recordVersion: string | null
  /** Optional mutation operation verb (e.g. 'create', 'update', 'delete', 'transfer', 'reindex', 'accept'). */
  operation?: string
  before: Record<string, unknown>
  after?: Record<string, unknown>
  display?: AiToolFieldDiffDisplayHints
}

/**
 * Single-record before-snapshot returned by `loadBeforeRecord` on a mutation
 * tool. Used by `prepareMutation` to compute a per-field diff against the
 * proposed patch in `toolCallArgs`. Tools that do not declare this resolver
 * or produce an empty preview are refused before creating an approval request.
 */
export interface AiToolLoadBeforeSingleRecord {
  recordId: string
  entityType: string
  recordVersion: string | null
  /** Optional mutation operation verb (e.g. 'create', 'update', 'delete', 'transfer', 'reindex', 'accept'). */
  operation?: string
  before: Record<string, unknown>
  after?: Record<string, unknown>
  display?: AiToolFieldDiffDisplayHints
}

/**
 * Optional display hints for mutation-preview diffs. Raw `before` / `after`
 * values remain persisted for execution and stale checks; these labels are
 * only for operator-facing cards, e.g. showing a pipeline stage name instead
 * of its UUID.
 */
export interface AiToolFieldDiffDisplayHints {
  fieldLabels?: Record<string, string>
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}

/**
 * Public MCP-compatible tool definition consumed by `ai-tools.ts` files and
 * `defineAiTool()`. Extends `McpToolDefinition` with optional focused-agent
 * metadata. All additive fields are optional so existing plain-object
 * definitions remain valid and backward compatible.
 *
 * @example
 * ```typescript
 * import type { AiToolDefinition } from '@open-mercato/ai-assistant'
 *
 * export const aiTools: AiToolDefinition[] = [...]
 * ```
 */
export interface AiToolDefinition<TInput = unknown, TOutput = unknown>
  extends McpToolDefinition<TInput, TOutput> {
  /** Human-friendly label for UI surfaces (falls back to `name`). */
  displayName?: string
  /** Free-form tags used by routing/search layers (e.g. `['read', 'catalog']`). */
  tags?: string[]
  /**
   * True when the tool performs a mutation. Defaults to false.
   * Mutation-capable tools are not automatically allowed in v1 focused agents
   * and must be explicitly whitelisted via the agent's `allowedTools`.
   */
  isMutation?: boolean
  /** Agent approval callbacks receive submitted arguments by default. Opt into Zod output for both preview and execution. */
  approvalInput?: 'submitted' | 'parsed'
  /**
   * True when the tool acts on multiple records in a single call. Routes the
   * `prepareMutation` wrapper into the batch code path (Step 5.6) — the tool
   * MUST carry `loadBeforeRecords` and emit a `records[]` array in its input.
   * Defaults to `false`.
   */
  isBulk?: boolean
  /**
   * Marks a mutation as destructive. Honored by the agent's
   * `mutationPolicy` gate:
   *
   *   - `read-only`               → tool blocked (regardless of this flag).
   *   - `confirm-required`        → every mutation requires approval (this
   *                                 flag is ignored — every write gates).
   *   - `destructive-confirm-required` → tools require approval ONLY when
   *                                 this flag resolves to `true`. Other
   *                                 mutations execute directly.
   *
   * Accepts either:
   *   - a static `boolean` (whole tool is destructive or not), OR
   *   - a predicate `(input) => boolean` evaluated at every call so a
   *     multi-operation tool (e.g. `customers.manage_deal_comment` with
   *     `operation: 'create' | 'update' | 'delete'`) can gate ONLY the
   *     destructive branches without splitting into multiple tools.
   *
   * Default `false`. Tool authors that delete data, change ownership, or
   * trigger irreversible side-effects MUST set this — boolean `true` for
   * single-operation tools, predicate for multi-operation tools.
   */
  isDestructive?: boolean | ((input: TInput) => boolean)
  /**
   * Optional single-record before-snapshot resolver used by `prepareMutation`
   * to compute a `fieldDiff[]` against the proposed patch in `toolCallArgs`.
   * When absent, the preview card ships with `fieldDiff: []` and a
   * `sideEffectsSummary` fallback message (spec Phase 3 WS-C §9).
   */
  loadBeforeRecord?: (
    input: TInput,
    context: McpToolContext,
  ) => Promise<AiToolLoadBeforeSingleRecord | null>
  /**
   * Optional batch before-snapshot resolver used by `prepareMutation` when
   * `isBulk === true`. Returns one entry per record being touched; each entry
   * is diffed against the matching patch shape inside `toolCallArgs.records[]`.
   */
  loadBeforeRecords?: (
    input: TInput,
    context: McpToolContext,
  ) => Promise<AiToolLoadBeforeRecord[]>
  /** Optional per-turn call budget enforced by the focused-agent runtime. */
  maxCallsPerTurn?: number
  /** Declares the tool can receive resolved attachment parts at runtime. */
  supportsAttachments?: boolean
  /** MCP channel controls. Omitted = exposed (today's behaviour). */
  mcp?: AiToolMcpOptions
  /** Identifies the agent the tool runs (set by agent-tool synthesis). */
  agentRef?: AiToolAgentRef
  /**
   * External agent runtime channel controls. Omitted = not callable by an
   * external runtime (closed by default).
   */
  external?: AiToolExternalOptions
}

/**
 * External agent runtime channel controls for an AI tool. A tool is callable on
 * the `external-runtime` channel only when `expose` is `true` and it declares
 * exactly one of `subjectArg` / `subjectFree`.
 */
export interface AiToolExternalOptions {
  /** Must be `true` for the tool to be callable on the external-runtime channel. Default `false`. */
  expose: boolean
  /** Required in addition to `isMutation` for a write tool to run on the channel. Default `false`. */
  allowMutation?: boolean
  /** Caller-facing description used when the tool is provisioned in the remote runtime. */
  description?: string
  /** Latency budget hint for the caller, in milliseconds. Default 3000, max 30000. */
  timeoutMs?: number
  /**
   * Name of the top-level argument that addresses the conversation's subject
   * record. The executor fills it from `externalScope.subject.id` when absent
   * and refuses a call whose value differs.
   */
  subjectArg?: string
  /** Entity type to require when the executor pins `subjectArg`. */
  subjectEntityType?: string
  /** Explicit declaration that the tool addresses no subject record. */
  subjectFree?: boolean
}

/**
 * Server-built scope of an external agent runtime call.
 */
export interface AiToolExternalScope {
  /** The orchestrator run the call belongs to. */
  runId: string
  /** Runtime key, e.g. `'elevenlabs'`. */
  runtimeKey: string
  /** The record the conversation is about, set by the server from the stored run. */
  subject?: { entityType: string; id: string }
}

/**
 * MCP channel controls for an AI tool.
 */
export interface AiToolMcpOptions {
  /** Set to `false` to hide the tool from MCP servers. Defaults to exposed. */
  expose?: boolean
  /**
   * How a mutation tool behaves when `OM_MCP_MUTATION_MODE=approval`.
   * `'queue'` (default) queues a pending action for approval; `'refuse'` hides
   * the tool from `tools/list` and rejects calls on the mcp/tools-api channels
   * because an approved execution could not reproduce it meaningfully.
   */
  approvalMode?: 'queue' | 'refuse'
  explicitDirectOnly?: boolean
  /** Optional output schema advertised as MCP `outputSchema`. */
  outputSchema?: z.ZodTypeAny
}

/**
 * Reference to the agent a synthesized agent tool runs.
 */
export interface AiToolAgentRef {
  agentId: string
  engine: 'ai-assistant' | 'dispatcher'
}
