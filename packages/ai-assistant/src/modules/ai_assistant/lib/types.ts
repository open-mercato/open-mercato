import type { AwilixContainer } from 'awilix'
import type { McpToolDefinition } from '@open-mercato/shared/lib/ai/tool-types'
import type { McpExposureConfig } from './mcp-exposure'

export type {
  McpToolContext,
  AiToolUiPartInput,
  AiToolEmittedUiPart,
  AiToolUiPartCollector,
  McpToolAuditCorrelation,
  McpToolDefinition,
  AiToolLoadBeforeRecord,
  AiToolLoadBeforeSingleRecord,
  AiToolFieldDiffDisplayHints,
  AiToolDefinition,
  AiToolMcpOptions,
  AiToolAgentRef,
  AiToolExternalOptions,
  AiToolExternalScope,
} from '@open-mercato/shared/lib/ai/tool-types'

/**
 * Options for tool registration.
 */
export interface ToolRegistrationOptions {
  /** Module identifier (e.g., 'customers', 'sales') */
  moduleId?: string
}

/**
 * Tool registry interface for DI.
 */
export interface McpToolRegistry {
  registerTool<TInput, TOutput>(
    tool: McpToolDefinition<TInput, TOutput>,
    options?: ToolRegistrationOptions
  ): void

  getTools(): Map<string, McpToolDefinition>

  getTool(name: string): McpToolDefinition | undefined

  listToolNames(): string[]

  listToolsByModule(moduleId: string): string[]
}

/**
 * MCP server configuration.
 */
export interface McpServerConfig {
  /** Server name for MCP identification */
  name: string
  /** Server version */
  version: string
  /** Enable debug logging */
  debug?: boolean
}

/**
 * Options for creating an MCP server.
 */
export interface McpServerOptions {
  config: McpServerConfig
  container: AwilixContainer
  /** Manual context (used when --tenant/--org/--user flags provided) */
  context?: {
    tenantId: string | null
    organizationId: string | null
    userId: string | null
  }
  /** API key secret for authentication (alternative to manual context) */
  apiKeySecret?: string
  /**
   * Explicit, loud opt-in for running without authentication as a superadmin
   * (development/testing only). When false/unset and no `apiKeySecret` or
   * `context.userId` is supplied, the server fails closed and refuses to start
   * instead of silently escalating to superadmin. NEVER enable in production.
   */
  allowUnauthenticatedSuperadmin?: boolean
  exposureConfig?: McpExposureConfig
  cliArgs?: Record<string, unknown>
}

/**
 * Result from tool execution.
 */
export interface ToolExecutionResult {
  success: boolean
  result?: unknown
  error?: string
  errorCode?:
    | 'NOT_FOUND'
    | 'UNAUTHORIZED'
    | 'VALIDATION_ERROR'
    | 'EXECUTION_ERROR'
    | 'MUTATION_REQUIRES_APPROVAL'
    | 'MUTATION_REQUESTER_UNRESOLVED'
    | 'AGENT_DISPATCHER_UNAVAILABLE'
    | 'AGENT_POLICY_DENIED'
    | 'RATE_LIMITED'
    | 'RATE_LIMIT_UNAVAILABLE'
    | 'NOT_EXPOSED'
    | 'MUTATION_NOT_ALLOWED'
    | 'SUBJECT_MISMATCH'
  pendingApproval?: { pendingActionId: string; expiresAt: string; recovered?: boolean }
  /** Set with `errorCode: 'RATE_LIMITED'`: seconds until the caller's agent-tool bucket refills. */
  retryAfterSeconds?: number
}

// =============================================================================
// Client Types
// =============================================================================

/**
 * Tool information returned by listTools().
 */
export type ToolInfo = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** MCP capability hints advertised for the tool (see `buildMcpToolAnnotations`). */
  annotations?: McpToolAnnotations
}

/** MCP `ToolAnnotations` values carried through remote and in-process clients. */
export type McpToolAnnotations = {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/**
 * Result from callTool().
 */
export type ToolResult = {
  success: boolean
  result?: unknown
  error?: string
}

/**
 * Common interface for all MCP client modes.
 */
export interface McpClientInterface {
  /** List available tools (filtered by API key's permissions) */
  listTools(): Promise<ToolInfo[]>

  /** Execute a tool */
  callTool(name: string, args: unknown): Promise<ToolResult>

  /** Close the client and release resources */
  close(): Promise<void>
}

/**
 * HTTP session data for tracking authenticated sessions.
 */
export type McpHttpSession = {
  sessionId: string
  keyId: string
  tenantId: string | null
  organizationId: string | null
  userId: string
  features: string[]
  isSuperAdmin: boolean
  createdAt: Date
}
