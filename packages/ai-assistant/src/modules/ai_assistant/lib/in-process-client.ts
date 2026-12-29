import { resolveMcpExposureConfig, isToolExposed } from './mcp-exposure'
import { resolveCorrelationId, isMutationTool, recordMcpToolCall, mapToolResultToAuditOutcome, resolveAuditActorUserId } from './mcp-audit'
import { createMcpRequestScope } from './mcp-request-scope'
import type { AwilixContainer } from 'awilix'
import type { z } from 'zod'
import { toolInputJsonSchema } from './tool-input-schema'
import { buildMcpToolAnnotations } from './mcp-tool-annotations'
import { getToolRegistry } from './tool-registry'
import { executeTool } from './tool-executor'
import { loadAllModuleTools } from './tool-loader'
import { authenticateMcpRequest, hasRequiredFeatures, type McpAuthSuccess } from './auth'
import type { McpToolContext, McpClientInterface, ToolInfo, ToolResult, McpToolDefinition } from './types'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

/**
 * Options for creating an in-process MCP client.
 */
export type InProcessClientOptions = {
  /** API key secret for authentication */
  apiKeySecret: string
  /** DI container */
  container: AwilixContainer
}

/**
 * Options for creating an in-process MCP client with direct auth context.
 * Used when the caller already has authenticated user context (e.g., from session).
 */
export type AuthContextOptions = {
  /** DI container */
  container: AwilixContainer
  /** Pre-authenticated user context */
  authContext: {
    tenantId: string | null
    organizationId: string | null
    userId: string
    userFeatures: string[]
    isSuperAdmin: boolean
  }
}

/**
 * Tool info with raw Zod schema for AI SDK integration.
 */
export type ToolInfoWithSchema = {
  name: string
  description: string
  inputSchema: z.ZodType<unknown>
}

/**
 * In-process MCP client for direct tool execution.
 *
 * This client executes tools directly without MCP protocol overhead,
 * making it the fastest option when running in the same process as
 * the LLM service.
 *
 * Authentication is still performed via API key to ensure proper
 * ACL filtering of available tools.
 */
export class InProcessMcpClient implements McpClientInterface {
  private auth: McpAuthSuccess
  private container: AwilixContainer
  private toolContext: McpToolContext
  private toolsLoaded = false

  private constructor(auth: McpAuthSuccess, container: AwilixContainer, private readonly keySecret?: string) {
    this.auth = auth
    this.container = container
    this.toolContext = {
      tenantId: auth.tenantId,
      organizationId: auth.organizationId,
      userId: auth.userId,
      ...(keySecret ? { principalApiKeyId: auth.keyId } : {}),
      ...(keySecret && auth.apiKeyUserId ? { apiKeyUserId: auth.apiKeyUserId } : {}),
      container,
      userFeatures: auth.features,
      isSuperAdmin: auth.isSuperAdmin,
    }
  }

  /**
   * Create and authenticate an in-process client using API key.
   */
  static async create(options: InProcessClientOptions): Promise<InProcessMcpClient> {
    const { apiKeySecret, container } = options

    const authResult = await authenticateMcpRequest(apiKeySecret, container)
    if (!authResult.success) {
      throw new Error(`Authentication failed: ${authResult.error}`)
    }

    return new InProcessMcpClient(authResult, container, apiKeySecret)
  }

  /**
   * Create an in-process client with pre-authenticated context.
   * Use this when you already have user auth context (e.g., from session auth).
   */
  static async createWithAuthContext(options: AuthContextOptions): Promise<InProcessMcpClient> {
    const { container, authContext } = options

    // Create a synthetic auth result (no API key lookup needed)
    const syntheticAuth: McpAuthSuccess = {
      success: true,
      keyId: 'session-auth',
      keyName: 'Session Authentication',
      tenantId: authContext.tenantId,
      organizationId: authContext.organizationId,
      userId: authContext.userId,
      features: authContext.userFeatures,
      isSuperAdmin: authContext.isSuperAdmin,
    }

    return new InProcessMcpClient(syntheticAuth, container)
  }

  /**
   * Ensure tools are loaded from all modules.
   */
  private async ensureToolsLoaded(): Promise<void> {
    if (!this.toolsLoaded) {
      await loadAllModuleTools()
      this.toolsLoaded = true
    }
  }

  /**
   * List available tools filtered by API key's permissions.
   * Returns JSON Schema format (for MCP protocol compatibility).
   */
  private async currentAuth(container: AwilixContainer): Promise<McpAuthSuccess> {
    if (this.keySecret) {
      const result = await authenticateMcpRequest(this.keySecret, container)
      if (!result.success || result.keyId !== this.auth.keyId || result.tenantId !== this.auth.tenantId ||
        result.organizationId !== this.auth.organizationId) throw new Error('MCP authorization expired')
      return result
    }
    const { userId, tenantId, organizationId } = this.auth
    const acl = await container.resolve<RbacService>('rbacService').loadAcl(userId, { tenantId, organizationId })
    return { ...this.auth, features: acl.features, isSuperAdmin: acl.isSuperAdmin }
  }

  private async exposedTools() {
    await this.ensureToolsLoaded()
    const scope = createMcpRequestScope(this.container)
    try {
      const auth = await this.currentAuth(scope)
      const exposure = resolveMcpExposureConfig(process.env)
      const rbac = scope.resolve<RbacService>('rbacService')
      return Array.from(getToolRegistry().getTools().values()).filter(tool =>
        isToolExposed(tool, exposure) && hasRequiredFeatures(tool.requiredFeatures, auth.features, auth.isSuperAdmin, rbac),
      )
    } finally {
      await scope.dispose()
    }
  }

  async listTools(): Promise<ToolInfo[]> {
    const accessibleTools = await this.exposedTools()
    return accessibleTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toolInputJsonSchema(tool.inputSchema),
      annotations: buildMcpToolAnnotations(tool),
    }))
  }

  /**
   * List available tools with raw Zod schemas.
   * Use this for AI SDK integration which requires Zod schemas.
   */
  async listToolsWithSchemas(): Promise<ToolInfoWithSchema[]> {
    const accessibleTools = await this.exposedTools()
    return accessibleTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
  }

  /**
   * Execute a tool directly.
   */
  async callTool(name: string, args: unknown): Promise<ToolResult> {
    await this.ensureToolsLoaded()

    const container = createMcpRequestScope(this.container)
    const exposure = resolveMcpExposureConfig(process.env)
    const startedAt = Date.now()
    const correlationId = resolveCorrelationId(null)
    const tool = getToolRegistry().getTool(name)
    const identity = {
      apiKeyId: this.keySecret ? this.auth.keyId : null,
      apiKeySessionUserId: this.auth.keySessionUserId ?? null,
      apiKeyCreatedBy: this.auth.keyCreatedBy ?? null,
      sessionUserId: this.keySecret ? null : this.auth.userId,
    }
    let outcome: ReturnType<typeof mapToolResultToAuditOutcome> = 'error'
    let errorCode: string | null = null
    let pendingActionIds: string[] | null = null
    try {
      const auth = await this.currentAuth(container)
      if (!tool || !isToolExposed(tool, exposure)) {
        outcome = 'denied'
        errorCode = 'NOT_FOUND'
        return { success: false, error: 'Tool not found' }
      }
      const context = { ...this.toolContext, container, userFeatures: auth.features, isSuperAdmin: auth.isSuperAdmin }
      if (auth.apiKeyUserId) context.apiKeyUserId = auth.apiKeyUserId
      else delete context.apiKeyUserId
      const result = await executeTool(name, args ?? {}, context, {
        channel: 'mcp', mutationMode: exposure.mutationMode, explicitDirectMode: exposure.explicitDirectMode,
        requester: { userId: resolveAuditActorUserId(identity), apiKeyId: identity.apiKeyId },
        correlationId,
      })
      outcome = mapToolResultToAuditOutcome(result)
      errorCode = result.errorCode ?? null
      if (result.pendingApproval) pendingActionIds = [result.pendingApproval.pendingActionId]
      return { success: result.success, result: result.pendingApproval ?? result.result, error: result.error }
    } finally {
      try {
        await recordMcpToolCall(container, {
          ...identity, toolName: name, tenantId: this.auth.tenantId, organizationId: this.auth.organizationId,
          channel: 'mcp', mcpServer: null, principal: this.keySecret ? 'api_key' : 'session',
          durationMs: Date.now() - startedAt, isMutation: isMutationTool(tool), args, correlationId,
          outcome, errorCode, pendingActionIds,
        })
      } finally {
        await container.dispose()
      }
    }
  }

  /**
   * Close the client (no-op for in-process).
   */
  async close(): Promise<void> {
    // No resources to clean up for in-process client
  }

  /**
   * Get the authenticated context info.
   */
  getAuthInfo(): {
    keyId: string
    keyName: string
    tenantId: string | null
    organizationId: string | null
    userId: string
    isSuperAdmin: boolean
  } {
    return {
      keyId: this.auth.keyId,
      keyName: this.auth.keyName,
      tenantId: this.auth.tenantId,
      organizationId: this.auth.organizationId,
      userId: this.auth.userId,
      isSuperAdmin: this.auth.isSuperAdmin,
    }
  }
}
