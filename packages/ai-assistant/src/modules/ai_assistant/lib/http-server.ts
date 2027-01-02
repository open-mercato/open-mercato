import { acceptsMcpRequest, bindMcpRequestScope } from './mcp-request-scope'
import { authenticateHttpApiKey } from './http-api-key-auth'
import { isRolelessMcpTransportKey } from './mcp-transport-key'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z, type ZodType } from 'zod'
import { getToolRegistry } from './tool-registry'
import { mcpEffectCapabilities, readMcpEffect } from './mcp-effect'
import { buildPendingApprovalMcpResponse, executeTool } from './tool-executor'
import { loadAllModuleTools, indexToolsForSearch } from './tool-loader'
import { extractApiKeyFromHeaders, hasRequiredFeatures } from './auth'
import { jsonSchemaToZod, toSafeZodSchema } from './schema-utils'
import { buildMcpToolAnnotations } from './mcp-tool-annotations'
import {
  advertisedOutputZodSchema,
  buildToolSuccessResponse,
  filterRunnableAgentTools,
  resolveAgentToolAuditIds,
  resolveAgentToolPendingActionIds,
  type AgentToolAuditIds,
} from './mcp-agent-tool-results'
import {
  assertValidMcpExposureConfig,
  filterToolsForCaller,
  inspectMcpListCallerBreadth,
  isToolExposed,
  buildDirectMutationModeWarning,
  buildMcpPerToolOverrideStartupNotice,
  describeMcpExposureConfig,
  resolveMcpExposureConfig,
  type McpExposureCaller,
  type McpExposureConfig,
} from './mcp-exposure'
import {
  loadEffectiveMcpPolicyContext,
  resolveLiveToolMutationMode,
} from './mcp-tool-policies'
import { runWithMcpToolExecutionObserver } from './mcp-tool-execution-observer'
import {
  CORRELATION_ID_HEADER,
  attachCorrelationMeta,
  extractSafeApiKeyPrefix,
  isMutationTool,
  logTransportAuthRejection,
  mapToolResultToAuditOutcome,
  recordMcpToolCall,
  recordMcpTransportAuthFailure,
  resolveAuditActorUserId,
  resolveCorrelationId,
  type McpAuditOutcome,
  type McpAuditPrincipal,
} from './mcp-audit'
import { createMcpSdkRefusalAudit, type McpSdkRefusalAudit } from './mcp-sdk-refusal-audit'
import type { AiToolDefinition, McpServerConfig, McpToolContext } from './types'
import type { SearchService } from '@open-mercato/search/service'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  findApiKeyBySecret,
  lookupSessionApiKeyWithSecret,
  type SessionApiKeyUnavailableReason,
} from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { isKmsUnavailableError } from '@open-mercato/core/modules/api_keys/services/kmsUnavailable'
import { ENCRYPTION_UNAVAILABLE_CODE } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveVerifiedSessionKeyUserId } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import { isLoopbackHost, resolveMcpHost } from './mcp-host-resolution'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveForcedLocale, resolveLocaleFromAcceptLanguage } from '@open-mercato/shared/lib/i18n/locale'

const logger = createLogger('ai_assistant').child({ component: 'mcp-http' })

const MCP_SESSION_TOKEN_REQUIRED_ERROR_KEY = 'ai_assistant.errors.mcpSessionTokenRequired'

const MCP_SESSION_UNAVAILABLE_MESSAGES: Record<SessionApiKeyUnavailableReason, { key: string; fallback: string }> = {
  'key-unavailable': {
    key: 'ai_assistant.errors.mcpSessionKeyUnavailable',
    fallback: 'Encryption is temporarily unavailable, so your chat session could not be verified. Please try again in a few moments.',
  },
  'secret-missing': {
    key: 'ai_assistant.errors.mcpSessionSecretMissing',
    fallback: 'This chat session was started while encryption was unavailable. Please close and reopen the chat window once encryption is back.',
  },
}

/**
 * Options for the HTTP MCP server.
 */
export type McpHttpServerOptions = {
  config: McpServerConfig
  container: AwilixContainer
  port: number
  exposureConfig?: McpExposureConfig
  cliArgs?: Record<string, unknown>
  /**
   * Bind address. Defaults to loopback (`127.0.0.1`) so the server (and its shared API key)
   * is not exposed off-host. Omitting a host to `net.Server.listen` binds every interface
   * (`0.0.0.0`/`::`), which exposes the server off-host; pass this explicitly to opt into
   * non-loopback access (for example container-to-container traffic in Docker Compose),
   * paired with network isolation/firewall rules and a strong, rotated key.
   */
  host?: string
  /**
   * Programmatic shutdown trigger, for callers (tests) that need to tear the
   * server down deterministically without sending a process-wide SIGINT/SIGTERM
   * — a real signal would also reach unrelated fixtures sharing the process.
   */
  signal?: AbortSignal
}

export type McpHttpRequestHandlerOptions = {
  host?: string
  config: McpServerConfig
  container: AwilixContainer
  exposureConfig: McpExposureConfig
  port?: number
}

export type McpHttpRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

const SESSION_TOKEN_HEADER = 'x-om-session-token'

type ConfiguredMcpServerKey = {
  secret: string
  source: 'env' | 'file'
}

async function readConfiguredMcpServerKey(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ConfiguredMcpServerKey | null> {
  const envKey = env.MCP_SERVER_API_KEY?.trim()
  if (envKey) return { secret: envKey, source: 'env' }
  const keyFile = env.MCP_SERVER_API_KEY_FILE?.trim() || env.MCP_API_KEY_FILE?.trim()
  if (!keyFile) return null
  try {
    const fileKey = (await readFile(keyFile, 'utf8')).trim()
    return fileKey ? { secret: fileKey, source: 'file' } : null
  } catch {
    return null
  }
}

async function isConfiguredDelegationKey(presentedKey: string): Promise<boolean> {
  const configured = await readConfiguredMcpServerKey()
  if (!configured) return false
  const expected = Buffer.from(configured.secret)
  const received = Buffer.from(presentedKey)
  return received.length === expected.length && timingSafeEqual(received, expected)
}

type ResolvedSessionContext = {
  context: McpToolContext
  sessionKeyId: string
}

type McpToolCallResponse = {
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function buildToolErrorResponse(payload: Record<string, unknown>): McpToolCallResponse {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload),
      },
    ],
    isError: true,
  }
}

function listRegistryTools(): AiToolDefinition[] {
  return Array.from(getToolRegistry().getTools().values()) as AiToolDefinition[]
}

function listExposedTools(exposureConfig: McpExposureConfig): AiToolDefinition[] {
  return listRegistryTools().filter((tool) => isToolExposed(tool, exposureConfig))
}

function buildExposureHealth(exposureConfig: McpExposureConfig) {
  const exposedTools = listExposedTools(exposureConfig)
  return {
    allowlist: exposureConfig.allow !== null,
    denylistCount: exposureConfig.deny.length,
    mutationMode: exposureConfig.mutationMode,
    maxMutationMode: exposureConfig.maxMutationModeInvalid ? 'deny' : (exposureConfig.maxMutationMode ?? null),
    perToolPoliciesEnabled: true,
    toolCount: exposedTools.length,
    agentToolCount: exposedTools.filter((tool) => Boolean(tool.agentRef)).length,
  }
}

function resolveProcessKmsService(container: AwilixContainer): KmsService | undefined {
  return container.resolve<KmsService | undefined>('kmsService', { allowUnregistered: true }) ?? undefined
}

type SessionResolution =
  | { status: 'ok'; session: ResolvedSessionContext }
  | { status: 'rejected' }
  | { status: 'unavailable'; reason: SessionApiKeyUnavailableReason }

async function lookupSessionKey(
  em: EntityManager,
  sessionToken: string,
  container: AwilixContainer,
) {
  try {
    return await lookupSessionApiKeyWithSecret(em, sessionToken, {
      kms: resolveProcessKmsService(container),
      retryWithFreshKms: true,
    })
  } catch (error) {
    if (!isKmsUnavailableError(error)) throw error
    logger.warn('Tenant encryption is unavailable; cannot verify the session token', { err: error })
    reportTelemetryError(error, { module: 'ai_assistant', code: 'ai_assistant.mcp_session_encryption_unavailable' })
    return { status: 'unavailable' as const, reason: 'key-unavailable' as const }
  }
}

/**
 * Resolve user context from session token.
 * Returns null if the session token cannot be used, for any reason.
 * Includes the decrypted API key secret for making authenticated API calls.
 */
export async function resolveSessionContext(
  sessionToken: string,
  baseContext: McpToolContext,
  transportKey: ApiKey,
  canDelegate: boolean,
  debug?: boolean
): Promise<ResolvedSessionContext | null> {
  const resolution = await resolveSession(sessionToken, baseContext, transportKey, canDelegate, debug)
  return resolution.status === 'ok' ? resolution.session : null
}

async function resolveSession(
  sessionToken: string,
  baseContext: McpToolContext,
  transportKey: ApiKey,
  canDelegate: boolean,
  debug?: boolean
): Promise<SessionResolution> {
  try {
    const em = baseContext.container.resolve<EntityManager>('em')
    const rbacService = baseContext.container.resolve<RbacService>('rbacService')

    // Look up ephemeral key by session token with decrypted secret
    const sessionResult = await lookupSessionKey(em, sessionToken, baseContext.container)
    if (sessionResult.status !== 'ok') {
      if (debug) {
        logger.debug('Session token not found, expired, or secret unavailable')
      }
      return sessionResult
    }

    const { key: sessionKey, secret: sessionSecret } = sessionResult
    if (sessionKey.id !== transportKey.id && !canDelegate) return { status: 'rejected' }
    if (!await isStaffTenantActive(em, sessionKey.tenantId)) return { status: 'rejected' }

    // Load ACL for the session user
    const userId = sessionKey.sessionUserId || sessionKey.createdBy
    if (!userId) {
      if (debug) {
        logger.debug('Session key has no associated user')
      }
      return { status: 'rejected' }
    }

    const acl = await rbacService.loadAcl(`api_key:${sessionKey.id}`, {
      tenantId: sessionKey.tenantId ?? null,
      organizationId: sessionKey.organizationId ?? null,
    })
    const apiKeyUserId = await resolveVerifiedSessionKeyUserId(em, sessionKey)

    if (debug) {
      logger.debug('Session context resolved', {
        userId,
        tenantId: sessionKey.tenantId,
        organizationId: sessionKey.organizationId,
        features: acl.features.length,
        isSuperAdmin: acl.isSuperAdmin,
        hasSessionSecret: !!sessionSecret,
      })
    }

    const session: ResolvedSessionContext = {
      sessionKeyId: sessionKey.id,
      context: {
        tenantId: sessionKey.tenantId ?? null,
        organizationId: sessionKey.organizationId ?? null,
        userId,
        container: baseContext.container,
        userFeatures: acl.features,
        isSuperAdmin: acl.isSuperAdmin,
        // Use the decrypted session secret for API calls (not the MCP server key)
        apiKeySecret: sessionSecret,
        principalApiKeyId: sessionKey.id,
        ...(apiKeyUserId ? { apiKeyUserId } : {}),
      },
    }
    return { status: 'ok', session }
  } catch (error) {
    if (debug) {
      logger.debug('Error resolving session context', { err: error })
    }
    return { status: 'rejected' }
  }
}

/**
 * Resolve user context from the server-level API key (header-based auth fallback).
 * Used when no session token is provided — loads the API key's ACL for RBAC.
 */
export async function resolveApiKeyContext(
  apiKeyRecord: ApiKey,
  baseContext: McpToolContext,
  debug?: boolean
): Promise<McpToolContext | null> {
  try {
    const rbacService = baseContext.container.resolve<RbacService>('rbacService')
    const userId = apiKeyRecord.sessionUserId ?? apiKeyRecord.createdBy
    if (!userId) {
      if (debug) {
        logger.debug('API key has no associated user')
      }
      return null
    }

    const acl = await rbacService.loadAcl(`api_key:${apiKeyRecord.id}`, {
      tenantId: apiKeyRecord.tenantId ?? null,
      organizationId: apiKeyRecord.organizationId ?? null,
    })
    const apiKeyUserId = await resolveVerifiedSessionKeyUserId(
      baseContext.container.resolve<EntityManager>('em'),
      apiKeyRecord,
    )

    if (debug) {
      logger.debug('API key context resolved', {
        userId,
        tenantId: apiKeyRecord.tenantId,
        organizationId: apiKeyRecord.organizationId,
        features: acl.features.length,
        isSuperAdmin: acl.isSuperAdmin,
      })
    }

    return {
      tenantId: apiKeyRecord.tenantId ?? null,
      organizationId: apiKeyRecord.organizationId ?? null,
      userId,
      container: baseContext.container,
      userFeatures: acl.features,
      isSuperAdmin: acl.isSuperAdmin,
      apiKeySecret: baseContext.apiKeySecret,
      principalApiKeyId: apiKeyRecord.id,
      ...(apiKeyUserId ? { apiKeyUserId } : {}),
    }
  } catch (error) {
    if (debug) {
      logger.debug('Error resolving API key context', { err: error })
    }
    return null
  }
}

function buildApiKeyToolContext(
  apiKeyRecord: ApiKey,
  container: AwilixContainer,
  apiKeySecret: string
): McpToolContext {
  return {
    tenantId: apiKeyRecord.tenantId ?? null,
    organizationId: apiKeyRecord.organizationId ?? null,
    userId: apiKeyRecord.createdBy ?? null,
    container,
    userFeatures: [],
    isSuperAdmin: false,
    apiKeySecret,
    principalApiKeyId: apiKeyRecord.id,
  }
}

type ApiKeyListCaller = McpExposureCaller & { discoveryOnly?: true }

/**
 * OpenCode discovers schemas before it has per-call session arguments. Only the
 * configured, verified, roleless transport key gets this catalog. Never derive
 * execution features from it or pass this flag to a tool handler.
 */
function apiKeyListCaller(
  key: ApiKey,
  context: McpToolContext,
  configured: boolean,
): ApiKeyListCaller {
  if (configured && isRolelessMcpTransportKey(key)
    && context.apiKeyUserId === key.sessionUserId
    && !context.isSuperAdmin && context.userFeatures.length === 0) {
    return { features: [], isSuperAdmin: false, discoveryOnly: true }
  }
  return { features: context.userFeatures, isSuperAdmin: context.isSuperAdmin }
}

export type ApiKeyListPrincipal = {
  caller: ApiKeyListCaller
  tenantId: string | null
  organizationId: string | null
}

/**
 * Resolve the `tools/list` principal and scope for an API key secret exactly as
 * the HTTP server does for a request without a session token header.
 */
export async function resolveApiKeyListPrincipal(
  container: AwilixContainer,
  apiKeySecret: string
): Promise<ApiKeyListPrincipal | null> {
  const em = container.resolve<EntityManager>('em')
  const apiKeyRecord = await findApiKeyBySecret(em, apiKeySecret)
  if (!apiKeyRecord || !await isStaffTenantActive(em, apiKeyRecord.tenantId)) return null
  const toolContext = buildApiKeyToolContext(apiKeyRecord, container, apiKeySecret)
  const apiKeyContext = await resolveApiKeyContext(apiKeyRecord, toolContext)
  const listContext = apiKeyContext ?? toolContext
  return {
    caller: apiKeyListCaller(apiKeyRecord, listContext, await isConfiguredDelegationKey(apiKeySecret)),
    tenantId: listContext.tenantId ?? null,
    organizationId: listContext.organizationId ?? null,
  }
}

/**
 * Resolve the `tools/list` principal for an API key secret exactly as the HTTP server does for a
 * request without a session token header. Returns null when the key is unknown or expired.
 */
export async function resolveApiKeyListCaller(
  container: AwilixContainer,
  apiKeySecret: string
): Promise<ApiKeyListCaller | null> {
  const principal = await resolveApiKeyListPrincipal(container, apiKeySecret)
  return principal ? principal.caller : null
}

type ListPrincipal = {
  caller: ApiKeyListCaller
  principal: McpAuditPrincipal
  tenantId: string | null
  organizationId: string | null
  sessionUserId: string | null
  sessionKeyId: string | null
}

/**
 * Resolve the principal whose ACL filters `tools/list` for a request.
 * A session header always narrows discovery to the caller's ACL. Without it,
 * use the configured transport catalog or the ordinary API key's ACL.
 * Returns null when the session token header is present but invalid or expired.
 */
async function resolveListPrincipal(
  config: McpServerConfig,
  toolContext: McpToolContext,
  apiKeyRecord: ApiKey,
  sessionHeaderToken: string | undefined,
  canDelegate: boolean,
): Promise<ListPrincipal | null> {
  if (sessionHeaderToken) {
    const resolvedSession = await resolveSessionContext(sessionHeaderToken, toolContext, apiKeyRecord, canDelegate, config.debug)
    if (!resolvedSession) return null
    const sessionContext = resolvedSession.context
    return {
      caller: { features: sessionContext.userFeatures, isSuperAdmin: sessionContext.isSuperAdmin },
      principal: 'session',
      tenantId: sessionContext.tenantId,
      organizationId: sessionContext.organizationId,
      sessionUserId: sessionContext.userId,
      sessionKeyId: resolvedSession.sessionKeyId,
    }
  }
  const apiKeyContext = await resolveApiKeyContext(apiKeyRecord, toolContext, config.debug)
  const listContext = apiKeyContext ?? toolContext
  return {
    caller: apiKeyListCaller(apiKeyRecord, listContext, canDelegate),
    principal: 'api_key',
    tenantId: listContext.tenantId,
    organizationId: listContext.organizationId,
    sessionUserId: null,
    sessionKeyId: null,
  }
}

type RefusalAuditOptions = {
  container: AwilixContainer
  apiKeyRecord: ApiKey
  listPrincipal: ListPrincipal
  correlationId: string
}

function createRefusalAudit({
  container,
  apiKeyRecord,
  listPrincipal,
  correlationId,
}: RefusalAuditOptions): McpSdkRefusalAudit {
  return createMcpSdkRefusalAudit(async (call) => {
    const registeredTool = getToolRegistry().getTools().get(call.toolName)
    await recordMcpToolCall(container, {
      ...resolveAgentToolAuditIds(registeredTool),
      toolName: call.toolName,
      tenantId: listPrincipal.tenantId,
      organizationId: listPrincipal.organizationId,
      sessionUserId: listPrincipal.sessionUserId,
      apiKeySessionUserId: apiKeyRecord.sessionUserId ?? null,
      apiKeyCreatedBy: apiKeyRecord.createdBy ?? null,
      channel: 'mcp',
      mcpServer: 'http',
      apiKeyId: apiKeyRecord.id,
      sessionKeyId: listPrincipal.sessionKeyId,
      principal: listPrincipal.principal,
      outcome: mapToolResultToAuditOutcome({ success: false, errorCode: call.errorCode }),
      errorCode: call.errorCode,
      durationMs: call.durationMs,
      isMutation: isMutationTool(registeredTool),
      pendingActionIds: null,
      correlationId,
      args: call.args,
    })
    return correlationId
  })
}

function readHandlerAbortSignal(extra: unknown): AbortSignal | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const signal = (extra as { signal?: unknown }).signal
  return signal instanceof AbortSignal ? signal : undefined
}

/**
 * Create a stateless MCP server instance for a single request.
 * Only tools passing the exposure config and list principal's discovery policy are registered, so
 * `tools/list` and `tools/call` see the same set. Per-call ACL checks still run at execution time
 * based on the session token provided in each tool call.
 * Returns null when the `x-om-session-token` header is invalid or expired.
 */
async function createMcpServerForRequest(
  config: McpServerConfig,
  toolContext: McpToolContext,
  apiKeyRecord: ApiKey,
  exposureConfig: McpExposureConfig,
  sessionHeaderToken: string | undefined,
  canDelegate: boolean,
  correlationId: string,
  acceptLanguage?: string,
): Promise<McpServer | null> {
  const listPrincipal = await resolveListPrincipal(config, toolContext, apiKeyRecord, sessionHeaderToken, canDelegate)
  if (!listPrincipal) return null

  const server = new McpServer(
    { name: config.name, version: config.version },
    { capabilities: { tools: {}, ...mcpEffectCapabilities(exposureConfig.mutationMode) } }
  )

  const listPolicy = await loadEffectiveMcpPolicyContext(toolContext.container, {
    tenantId: listPrincipal.tenantId,
    organizationId: listPrincipal.organizationId,
    envConfig: exposureConfig,
    bypassCache: false,
  })

  const tools = await filterRunnableAgentTools(
    listPrincipal.caller.discoveryOnly
      ? listRegistryTools().filter((tool) => isToolExposed(tool, listPolicy.policy.envConfig, listPolicy.policy))
      : filterToolsForCaller(listRegistryTools(), listPolicy.policy.envConfig, listPrincipal.caller, listPolicy.policy),
    toolContext.container
  )
  const refusalAudit = createRefusalAudit({
    container: toolContext.container,
    apiKeyRecord,
    listPrincipal,
    correlationId,
  })

  if (config.debug) {
    logger.debug('Registering tools filtered for list principal (ACL also checked per-call)', {
      toolCount: tools.length,
      listPrincipal: listPrincipal.caller.discoveryOnly ? 'transport_discovery' : listPrincipal.principal,
    })
  }

  for (const tool of tools) {
    if (config.debug) {
      logger.debug('Registering tool', { toolName: tool.name })
    }

    // Convert Zod schema to a "safe" schema without Date types
    // This uses JSON Schema round-trip to avoid issues with MCP SDK's internal conversion
    // Also inject _sessionToken as an optional parameter so the AI knows to pass it
    let safeSchema: ZodType | undefined
    if (tool.inputSchema) {
      try {
        // Convert to JSON Schema first
        const jsonSchema = z.toJSONSchema(tool.inputSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>

        // Inject _sessionToken into the JSON schema properties
        const properties = (jsonSchema.properties ?? {}) as Record<string, unknown>
        properties._sessionToken = {
          type: 'string',
          description: 'Session authorization token. REQUIRED for all tool calls — omitting it fails the call closed.',
        }
        jsonSchema.properties = properties

        // Convert back to Zod with passthrough to allow extra properties
        const converted = jsonSchemaToZod(jsonSchema)
        // Use type assertion since we know it's an object schema (we added properties above)
        safeSchema = (converted as z.ZodObject<any>).passthrough()
      } catch (error) {
        if (config.debug) {
          logger.debug('Skipping tool: schema conversion failed', { toolName: tool.name, err: error })
        }
        continue
      }
    } else {
      // If no schema, create one with just _sessionToken
      safeSchema = z.object({
        _sessionToken: z
          .string()
          .optional()
          .describe('Session authorization token (REQUIRED for all tool calls)'),
      })
    }

    const outputSchema = advertisedOutputZodSchema(tool)

    // Wrap in try/catch to handle any remaining edge cases
    try {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: safeSchema,
          ...(outputSchema ? { outputSchema } : {}),
          annotations: buildMcpToolAnnotations(tool),
        },
        async (args: unknown, extra: unknown) => {
          refusalAudit.markHandled(extra)
          const toolArgs = (args ?? {}) as Record<string, unknown>
          const startedAt = Date.now()

          // Extract session token from args
          const argumentToken = typeof toolArgs._sessionToken === 'string' ? toolArgs._sessionToken : undefined
          const sessionToken = sessionHeaderToken ?? argumentToken
          delete toolArgs._sessionToken // Remove before passing to tool handler

          // Always log tool calls for debugging
          logger.debug('Tool call received', {
            toolName: tool.name,
            hasSessionToken: !!sessionToken,
            argKeys: Object.keys(toolArgs ?? {}).join(','),
            correlationId,
          })

          let effectiveContext = toolContext
          let principal: McpAuditPrincipal = 'api_key'
          let sessionKeyId: string | null = null

          const complete = async (
            response: McpToolCallResponse,
            outcome: McpAuditOutcome,
            errorCode: string | null,
            pendingActionIds: string[] | null = null,
            agentAuditIds: AgentToolAuditIds = resolveAgentToolAuditIds(tool)
          ) => {
            await recordMcpToolCall(toolContext.container, {
              ...agentAuditIds,
              toolName: tool.name,
              tenantId: effectiveContext.tenantId,
              organizationId: effectiveContext.organizationId,
              sessionUserId: principal === 'session' ? effectiveContext.userId : null,
              apiKeySessionUserId: apiKeyRecord.sessionUserId ?? null,
              apiKeyCreatedBy: apiKeyRecord.createdBy ?? null,
              channel: 'mcp',
              mcpServer: 'http',
              apiKeyId: apiKeyRecord.id,
              sessionKeyId,
              principal,
              outcome,
              errorCode,
              durationMs: Date.now() - startedAt,
              isMutation: tool.isMutation === true,
              pendingActionIds,
              correlationId,
              args: toolArgs,
            })
            return attachCorrelationMeta(response, correlationId)
          }

          // Resolve user context from session token
          if (sessionToken) {
            const tokensMatch = !argumentToken || !sessionHeaderToken || argumentToken === sessionHeaderToken
            const resolution: SessionResolution = tokensMatch
              ? await resolveSession(sessionToken, toolContext, apiKeyRecord, canDelegate, config.debug)
              : { status: 'rejected' }
            if (resolution.status === 'ok') {
              const resolvedSession = resolution.session
              // Session context includes the decrypted API key secret + session ID for memory layer
              effectiveContext = { ...resolvedSession.context, sessionId: `session_${resolvedSession.sessionKeyId}` }
              principal = 'session'
              sessionKeyId = resolvedSession.sessionKeyId
            } else if (resolution.status === 'unavailable') {
              const { translate } = await resolveTranslations()
              const message = MCP_SESSION_UNAVAILABLE_MESSAGES[resolution.reason]
              return complete(
                buildToolErrorResponse({
                  error: translate(message.key, message.fallback),
                  code: ENCRYPTION_UNAVAILABLE_CODE,
                }),
                'error',
                ENCRYPTION_UNAVAILABLE_CODE
              )
            } else {
              // Session token expired - return user-friendly error for AI to relay
              return complete(
                buildToolErrorResponse({
                  error: 'Your chat session has expired. Please close and reopen the chat window to continue.',
                  code: 'SESSION_EXPIRED',
                }),
                'denied',
                'SESSION_EXPIRED'
              )
            }
          } else {
            // No session token — fail closed rather than silently authorizing this call
            // with the transport key's ACL. The HTTP transport is the chat-facing surface;
            // it has no header-only operator mode. Operator/automation access that must
            // bypass per-user session tokens uses the structurally separate stdio transport
            // (`mcp:serve`, authenticated via `OPEN_MERCATO_API_KEY` or `--user <id>`; the
            // dev/test-only `--allow-unauthenticated-superadmin` flag is not a production
            // substitute), which a chat turn can never reach (#5173).
            const { translate } = await resolveTranslations()
            return complete(
              buildToolErrorResponse({
                error: translate(
                  MCP_SESSION_TOKEN_REQUIRED_ERROR_KEY,
                  'Authentication failed: a session token (_sessionToken) is required for this tool call.'
                ),
                code: 'UNAUTHORIZED',
              }),
              'denied',
              'UNAUTHORIZED'
            )
          }

          // Check if user has required permissions for this tool
          if (tool.requiredFeatures?.length) {
            const rbacService = effectiveContext.container.resolve<RbacService>('rbacService')
            const hasAccess = hasRequiredFeatures(
              tool.requiredFeatures,
              effectiveContext.userFeatures,
              effectiveContext.isSuperAdmin,
              rbacService
            )
            if (!hasAccess) {
              return complete(
                buildToolErrorResponse({
                  error: `Insufficient permissions for tool "${tool.name}". Required: ${tool.requiredFeatures.join(', ')}`,
                  code: 'UNAUTHORIZED',
                }),
                'denied',
                'UNAUTHORIZED'
              )
            }
          }

          // Live DB policy recheck for mutations and per-call scope re-evaluation (e.g. _sessionToken switching scope)
          const livePolicy = await resolveLiveToolMutationMode(effectiveContext.container, tool, {
            tenantId: effectiveContext.tenantId,
            organizationId: effectiveContext.organizationId,
            envConfig: exposureConfig,
          })
          if (!isToolExposed(tool, livePolicy.policy.envConfig, livePolicy.policy)) {
            return complete(
              buildToolErrorResponse({
                error: `Tool "${tool.name}" not found`,
                code: 'NOT_FOUND',
              }),
              'denied',
              'NOT_FOUND'
            )
          }

          try {
            const handlerSignal = readHandlerAbortSignal(extra)
            const executionContext = handlerSignal
              ? { ...effectiveContext, abortSignal: handlerSignal }
              : effectiveContext
            const result = await runWithMcpToolExecutionObserver(
              toolContext.container,
              {
                sessionId: executionContext.sessionId,
                toolName: tool.name,
                tenantId: executionContext.tenantId,
                organizationId: executionContext.organizationId,
                correlationId,
              },
              () =>
                executeTool(tool.name, toolArgs, executionContext, {
                  ...readMcpEffect(extra),
                  channel: 'mcp',
                  mutationMode: livePolicy.effectiveModeForExecutor,
                  ...(livePolicy.explicitDirectMode ? { explicitDirectMode: true } : {}),
                  validationLocale: resolveForcedLocale(process.env) ?? resolveLocaleFromAcceptLanguage(acceptLanguage) ?? undefined,
                  requester: {
                    userId: resolveAuditActorUserId({
                      sessionUserId: principal === 'session' ? executionContext.userId : null,
                      apiKeySessionUserId: apiKeyRecord.sessionUserId ?? null,
                      apiKeyCreatedBy: apiKeyRecord.createdBy ?? null,
                    }),
                    apiKeyId: principal === 'session' ? sessionKeyId : apiKeyRecord.id,
                  },
                  correlationId,
                }),
            )
            const outcome = mapToolResultToAuditOutcome(result)

            if (result.pendingApproval) {
              return complete(
                buildPendingApprovalMcpResponse(result),
                outcome,
                null,
                [result.pendingApproval.pendingActionId]
              )
            }

            if (!result.success) {
              logger.error('Tool call failed', { toolName: tool.name, err: result.error, code: result.errorCode, correlationId })
              return complete(
                buildToolErrorResponse({ error: result.error, code: result.errorCode }),
                outcome,
                result.errorCode ?? null
              )
            }

            logger.debug('Tool call succeeded', { toolName: tool.name, correlationId })
            return complete(
              buildToolSuccessResponse(tool, result.result),
              outcome,
              null,
              resolveAgentToolPendingActionIds(tool, result.result),
              resolveAgentToolAuditIds(tool, result.result)
            )
          } catch (err) {
            logger.error('Tool call threw', { toolName: tool.name, err, correlationId })
            return complete(
              buildToolErrorResponse({ error: err instanceof Error ? err.message : 'Unknown error', code: 'EXCEPTION' }),
              'error',
              'EXCEPTION'
            )
          }
        }
      )
      refusalAudit.markRegistered(tool.name)
    } catch (error) {
      // Skip tools with schemas that can't be registered
      if (config.debug) {
        logger.debug('Skipping tool: registration failed', { toolName: tool.name, err: error })
      }
      continue
    }
  }

  refusalAudit.attach(server)
  return server
}

/**
 * Maximum request body size (1MB).
 * Prevents memory exhaustion from oversized payloads.
 */
const MAX_BODY_SIZE = 1 * 1024 * 1024

/**
 * Parse JSON body from request with size limit.
 */
async function parseJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalSize = 0

    req.on('data', (chunk: Buffer) => {
      totalSize += chunk.length
      if (totalSize > MAX_BODY_SIZE) {
        chunks.length = 0
        reject(new Error('Request payload too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (totalSize > MAX_BODY_SIZE) return
      try {
        const body = Buffer.concat(chunks).toString('utf-8')
        resolve(body ? JSON.parse(body) : undefined)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

/**
 * Build the HTTP request handler for the MCP server without binding a port.
 */
export function createMcpHttpRequestHandler(options: McpHttpRequestHandlerOptions): McpHttpRequestHandler {
  const { config, container: rootContainer, exposureConfig } = options
  const port = options.port ?? 0

  return async (req: IncomingMessage, res: ServerResponse) => {
    if (!acceptsMcpRequest(req, options.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Forbidden' }))
      return
    }
    const url = new URL(req.url || '/', `http://localhost:${port}`)

    // Health check endpoint
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        status: 'ok',
        tools: getToolRegistry().listToolNames().length,
        exposure: buildExposureHealth(exposureConfig),
        timestamp: new Date().toISOString(),
      }))
      return
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }

    logger.debug('Request received', { method: req.method, path: url.pathname })

    // Extract headers
    const headers: Record<string, string | undefined> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key] = Array.isArray(value) ? value[0] : value
    }

    const correlationId = resolveCorrelationId(headers[CORRELATION_ID_HEADER])
    const remoteAddress = req.socket?.remoteAddress ?? null

    // Server-level authentication via database lookup
    const providedApiKey = extractApiKeyFromHeaders(headers)
    if (!providedApiKey) {
      logTransportAuthRejection({
        reason: 'api_key_missing',
        keyPrefix: null,
        remoteAddress,
        correlationId,
        mcpServer: 'http',
      })
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'API key required (x-api-key header)' }))
      return
    }

    // Validate API key against database (prefix lookup + bcrypt verify + expiry + active-tenant check)
    const container = bindMcpRequestScope(rootContainer, res)
    const apiKeyRecord = await authenticateHttpApiKey(
      () => container.resolve<EntityManager>('em'),
      providedApiKey,
      res,
      req.headers['accept-language'],
      {
        onReject: async (reason, verifiedApiKey) => {
          if (reason === 'tenant_inactive' && verifiedApiKey) {
            await recordMcpTransportAuthFailure(container, {
              tenantId: verifiedApiKey.tenantId ?? null,
              organizationId: verifiedApiKey.organizationId ?? null,
              apiKeyId: verifiedApiKey.id,
              apiKeySessionUserId: verifiedApiKey.sessionUserId ?? null,
              apiKeyCreatedBy: verifiedApiKey.createdBy ?? null,
              reason: 'tenant_inactive',
              correlationId,
              mcpServer: 'http',
            })
            return
          }
          logTransportAuthRejection({
            reason,
            keyPrefix: extractSafeApiKeyPrefix(providedApiKey),
            remoteAddress,
            correlationId,
            mcpServer: 'http',
          })
        },
      },
    )
    if (!apiKeyRecord) return

    try {
      if (config.debug) {
        logger.debug('Server-level auth passed', { method: req.method, keyPrefix: apiKeyRecord.keyPrefix })
      }

      // Create base tool context using API key's tenant/org scope
      // Session tokens can override with user-specific permissions
      const toolContext = buildApiKeyToolContext(apiKeyRecord, container, providedApiKey)

      const mcpServer = await createMcpServerForRequest(
        config,
        toolContext,
        apiKeyRecord,
        exposureConfig,
        headers[SESSION_TOKEN_HEADER],
        await isConfiguredDelegationKey(providedApiKey),
        correlationId,
        headers['accept-language'],
      )
      if (!mcpServer) {
        await recordMcpTransportAuthFailure(container, {
          tenantId: apiKeyRecord.tenantId ?? null,
          organizationId: apiKeyRecord.organizationId ?? null,
          apiKeyId: apiKeyRecord.id,
          apiKeySessionUserId: apiKeyRecord.sessionUserId ?? null,
          apiKeyCreatedBy: apiKeyRecord.createdBy ?? null,
          reason: 'session_token_invalid',
          correlationId,
          mcpServer: 'http',
        })
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid or expired session token' }))
        return
      }

      // Create stateless transport (no session ID generator = stateless)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: req.method === 'POST',
      })

      if (config.debug) {
        // Check registered tools on the server
        const registeredTools = (mcpServer as any)._registeredTools || {}
        logger.debug('Registered tools in McpServer', { toolNames: Object.keys(registeredTools).join(',') })
        logger.debug('Tool handlers initialized', { initialized: (mcpServer as any)._toolHandlersInitialized })
      }

      // Connect server to transport
      await mcpServer.connect(transport)

      // Cleanup once the response is done or the client disconnects; closing
      // the transport aborts in-flight tool handlers through their signal.
      res.on('close', () => {
        transport.close()
        mcpServer.close()
        if (config.debug) {
          logger.debug('Request completed, cleaned up')
        }
      })

      // Handle the request
      if (req.method === 'POST') {
        const body = await parseJsonBody(req)
        await transport.handleRequest(req, res, body)
      } else {
        await transport.handleRequest(req, res)
      }
    } catch (error) {
      logger.error('Error handling request', { err: error })
      if (!res.headersSent) {
        // Handle payload too large error
        if (error instanceof Error && error.message === 'Request payload too large') {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Request payload too large (max 1MB)' }))
          return
        }

        if (error instanceof SyntaxError) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Invalid JSON' }))
          return
        }
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: 'Internal server error',
            },
            id: null,
          })
        )
      }
    }
  }
}

/**
 * Diagnostic startup check for the configured MCP transport key (`MCP_SERVER_API_KEY`
 * or `MCP_SERVER_API_KEY_FILE` / `MCP_API_KEY_FILE`). Because `mcp:serve-http` uses
 * this key's ACL for `tools/list` when no `x-om-session-token` header is sent, logs
 * a minimal warning when the key holds `isSuperAdmin` or global wildcard `*`.
 * Never logs the secret, key id, or key prefix, and never blocks server startup.
 */
export async function warnIfOverlyBroadMcpServerApiKey(
  container: AwilixContainer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    const configured = await readConfiguredMcpServerKey(env)
    if (!configured) return false
    const caller = await resolveApiKeyListCaller(container, configured.secret)
    if (!caller) return false
    const breadth = inspectMcpListCallerBreadth(caller)
    if (!breadth.isBroad) return false
    logger.warn(
      'Configured MCP_SERVER_API_KEY has overly broad permissions for tools/list; consider scoping the transport key to least-privilege roles without isSuperAdmin or "*"',
      {
        source: configured.source,
        isSuperAdmin: breadth.isSuperAdmin,
        hasWildcard: breadth.hasWildcard,
      },
    )
    return true
  } catch (error) {
    logger.debug('Skipped MCP_SERVER_API_KEY scope check at startup', { err: error })
    reportTelemetryError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.mcp_server_key_scope_check_failed',
    })
    return false
  }
}

function logExposureConfig(exposureConfig: McpExposureConfig): void {
  logger.info('MCP exposure config', describeMcpExposureConfig(exposureConfig, listRegistryTools()))
  const directMutationWarning = buildDirectMutationModeWarning(exposureConfig, listRegistryTools())
  if (directMutationWarning) {
    logger.warn(directMutationWarning)
  }
  const perToolNotice = buildMcpPerToolOverrideStartupNotice(exposureConfig)
  if (perToolNotice) {
    logger.info(perToolNotice)
  }
}

/**
 * Run MCP server with HTTP transport (stateless mode).
 *
 * Each request creates a new MCP server instance and transport.
 * The server authenticates requests using API keys from the x-api-key header.
 */
export async function runMcpHttpServer(options: McpHttpServerOptions): Promise<void> {
  const { config, container, port } = options
  if (!options.exposureConfig) assertValidMcpExposureConfig(process.env, options.cliArgs ?? {})
  const exposureConfig = options.exposureConfig ?? resolveMcpExposureConfig(process.env, options.cliArgs ?? {})
  const host = resolveMcpHost(options.host, undefined)

  await loadAllModuleTools()

  // Generate and cache entity graph for understand_entity tool
  try {
    const { extractEntityGraph, cacheEntityGraph } = await import('./entity-graph')
    const { getOrm } = await import('@open-mercato/shared/lib/db/mikro')

    const orm = await getOrm()
    const graph = await extractEntityGraph(orm)
    cacheEntityGraph(graph)
    logger.info('Entity graph generated', { entities: graph.nodes.length, relationships: graph.edges.length })
  } catch (error) {
    logger.warn('Entity graph generation skipped', { err: error })
  }

  // Pre-cache rich OpenAPI spec for Code Mode search tool (prefers runtime module registry over static JSON)
  try {
    const { loadRichOpenApiSpec } = await import('./api-endpoint-index')
    const spec = await loadRichOpenApiSpec()
    if (spec) {
      logger.info('Rich OpenAPI spec cached for Code Mode (with requestBody schemas)')
    } else {
      logger.warn('OpenAPI spec not available')
    }
  } catch (error) {
    logger.warn('OpenAPI spec caching skipped', { err: error })
  }

  // Index tools and entity schemas for hybrid search discovery (if search service available)
  try {
    const searchService = container.resolve('searchService') as SearchService

    // Index MCP tools
    await indexToolsForSearch(searchService)

    // Index entity schemas for hybrid search
    try {
      const { getCachedEntityGraph } = await import('./entity-graph')
      const { indexEntitiesForSearch } = await import('./entity-index')
      const graph = getCachedEntityGraph()
      if (graph) {
        const { count } = await indexEntitiesForSearch(searchService, graph)
        if (count > 0) {
          logger.info('Indexed entity schemas for hybrid search', { count })
        }
      }
    } catch (entityError) {
      logger.warn('Entity schema indexing skipped', { err: entityError })
    }
  } catch (error) {
    // Search service might not be configured - discovery will use fallback
    logger.warn('Search indexing skipped (search service not available)', { err: error })
  }

  logExposureConfig(exposureConfig)

  const httpServer = createServer(createMcpHttpRequestHandler({ config, container, exposureConfig, port, host }))

  const toolCount = getToolRegistry().listToolNames().length

  logger.info('Starting MCP HTTP server', { name: config.name, version: config.version })
  logger.info('Endpoint ready', { endpoint: `http://localhost:${port}/mcp` })
  logger.info('Health endpoint ready', { endpoint: `http://localhost:${port}/health` })
  logger.info('Tools registered', { toolCount })
  logger.info('Mode: stateless (new server per request)')
  logger.info('Server auth: API key validated against database (x-api-key header)')
  logger.info('User auth: session token (_sessionToken) required for every tool call — no header-only fallback')
  if (!isLoopbackHost(host)) {
    logger.warn('Binding beyond loopback — ensure a firewall and a strong, rotated MCP_SERVER_API_KEY', { host })
  }

  // Return a Promise that keeps the process alive until shutdown
  return new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => {
      logger.info('Server listening', { host, port })
      void warnIfOverlyBroadMcpServerApiKey(container)
    })

    const shutdown = async () => {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      logger.info('Shutting down')
      httpServer.close(() => {
        logger.info('Server closed')
        resolve()
      })
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)

    if (options.signal) {
      if (options.signal.aborted) void shutdown()
      else options.signal.addEventListener('abort', () => void shutdown(), { once: true })
    }
  })
}
