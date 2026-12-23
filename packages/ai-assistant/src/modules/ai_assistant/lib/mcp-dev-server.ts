import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  API_KEY_VERIFICATION_THROTTLE_HEADER,
  ApiKeyVerificationRateLimitError,
} from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z, type ZodType } from 'zod'
import { getToolRegistry } from './tool-registry'
import { buildPendingApprovalMcpResponse, executeTool } from './tool-executor'
import { loadAllModuleTools, indexToolsForSearch } from './tool-loader'
import { authenticateMcpRequest, extractApiKeyFromHeaders } from './auth'
import {
  assertValidMcpExposureConfig,
  buildDirectMutationModeWarning,
  buildMcpPerToolOverrideStartupNotice,
  describeMcpExposureConfig,
  filterToolsForCaller,
  isToolExposed,
  resolveMcpExposureConfig,
  type McpEffectivePolicyContext,
  type McpExposureConfig,
} from './mcp-exposure'
import {
  loadEffectiveMcpPolicyContext,
  resolveLiveToolMutationMode,
} from './mcp-tool-policies'
import { jsonSchemaToZod } from './schema-utils'
import { buildMcpToolAnnotations } from './mcp-tool-annotations'
import {
  advertisedOutputZodSchema,
  buildToolSuccessResponse,
  filterRunnableAgentTools,
  resolveAgentToolAuditIds,
  resolveAgentToolPendingActionIds,
  type AgentToolAuditIds,
} from './mcp-agent-tool-results'
import { getApiKeyFromMcpJson } from './mcp-dev-key-resolution'
import {
  CORRELATION_ID_HEADER,
  EMPTY_MCP_AUDIT_IDENTITY,
  attachCorrelationMeta,
  extractSafeApiKeyPrefix,
  isMutationTool,
  logTransportAuthRejection,
  mapToolResultToAuditOutcome,
  recordMcpToolCall,
  resolveAuditActorUserId,
  resolveCorrelationId,
  type McpAuditIdentity,
  type McpAuditOutcome,
} from './mcp-audit'
import { isLoopbackHost, resolveMcpHost } from './mcp-host-resolution'
import { createMcpSdkRefusalAudit } from './mcp-sdk-refusal-audit'
import { reportAiAssistantError } from './report-ai-assistant-error'
import type { McpToolContext, McpToolDefinition } from './types'
import type { SearchService } from '@open-mercato/search/service'

const logger = createLogger('ai_assistant')

const DEFAULT_PORT = 3001
const SHUTDOWN_GRACE_MS = 1_000

const log = (message: string, ...args: unknown[]) => {
  logger.info(message, args.length > 0 ? { details: args.map((arg) => String(arg)).join(' ') } : undefined)
}

/**
 * Constant-time API-key comparison, length-guarded (`timingSafeEqual` throws on a length
 * mismatch rather than reporting `false`). A plain `!==` short-circuits at the first
 * differing byte, leaking a timing side channel an attacker can use to recover the key
 * one byte at a time — AGENTS.md mandates constant-time comparison for this class of check.
 */
export function isMatchingApiKey(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected)
  const providedBuffer = Buffer.from(provided)
  if (expectedBuffer.length !== providedBuffer.length) return false
  return timingSafeEqual(expectedBuffer, providedBuffer)
}

/**
 * Maximum request body size (1MB).
 */
const MAX_BODY_SIZE = 1 * 1024 * 1024

type DevMcpAuthentication = Extract<Awaited<ReturnType<typeof authenticateMcpRequest>>, { success: true }>

export function buildDevToolContext(
  authResult: DevMcpAuthentication,
  container: McpToolContext['container'],
  apiKey: string,
  sessionId: string,
): McpToolContext {
  return {
    tenantId: authResult.tenantId,
    organizationId: authResult.organizationId,
    userId: authResult.userId,
    container,
    userFeatures: authResult.features,
    isSuperAdmin: authResult.isSuperAdmin,
    apiKeySecret: apiKey,
    principalApiKeyId: authResult.keyId,
    ...(authResult.apiKeyUserId ? { apiKeyUserId: authResult.apiKeyUserId } : {}),
    sessionId,
  }
}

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
        req.destroy()
        reject(new Error('Request payload too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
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
 * Wrap the long-lived dev container so each `authenticateMcpRequest` call resolves a
 * fresh EntityManager fork with an empty identity map.
 */
function createPerRequestAuthContainer(container: McpToolContext['container']): McpToolContext['container'] {
  let freshEm: unknown
  let hasFreshEm = false
  return Object.create(container, {
    resolve: {
      value(name: string, resolveOptions?: unknown) {
        if (name === 'em') {
          if (!hasFreshEm) {
            const baseEm = (container.resolve as (token: string, opts?: unknown) => unknown)('em', resolveOptions)
            // Fresh EM per request so identity map never returns stale ApiKey fields or flushes concurrently.
            freshEm =
              baseEm && typeof baseEm === 'object' && typeof (baseEm as { fork?: unknown }).fork === 'function'
                ? (baseEm as { fork: (opts: { clear: boolean }) => unknown }).fork({ clear: true })
                : baseEm
            hasFreshEm = true
          }
          return freshEm
        }
        return (container.resolve as (token: string, opts?: unknown) => unknown)(name, resolveOptions)
      },
    },
  }) as McpToolContext['container']
}

/**
 * Create MCP server with tools pre-authenticated for dev use.
 * No session tokens required - uses API key authentication directly.
 */
export function createDevMcpServer(
  toolContext: McpToolContext,
  authFeatures: string[],
  isSuperAdmin: boolean,
  debug: boolean,
  exposureConfig: McpExposureConfig = resolveMcpExposureConfig(process.env),
  auditIdentity: McpAuditIdentity = EMPTY_MCP_AUDIT_IDENTITY,
  candidateTools?: McpToolDefinition[],
  listPolicy?: McpEffectivePolicyContext,
): McpServer {
  const server = new McpServer(
    { name: 'open-mercato-mcp-dev', version: '0.1.0' },
    { capabilities: { tools: {} } }
  )

  const registry = getToolRegistry()
  const tools = candidateTools ?? Array.from(registry.getTools().values())

  const effectiveListConfig = listPolicy ? listPolicy.envConfig : exposureConfig
  const accessibleTools = filterToolsForCaller(
    tools,
    effectiveListConfig,
    { features: authFeatures, isSuperAdmin },
    listPolicy,
  )

  if (debug) {
    log(`Registering ${accessibleTools.length}/${tools.length} tools (filtered by exposure config and API key permissions)`)
  }

  const refusalAudit = createMcpSdkRefusalAudit(async (call) => {
    const correlationId = resolveCorrelationId(null)
    const registeredTool = registry.getTools().get(call.toolName)
    await recordMcpToolCall(toolContext.container, {
      ...auditIdentity,
      ...resolveAgentToolAuditIds(registeredTool),
      toolName: call.toolName,
      tenantId: toolContext.tenantId,
      organizationId: toolContext.organizationId,
      channel: 'mcp',
      mcpServer: 'dev',
      sessionKeyId: null,
      principal: 'api_key',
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

  for (const tool of accessibleTools) {
    if (debug) {
      log(`Registering tool: ${tool.name}`)
    }

    // Convert Zod schema to safe schema without Date types
    let safeSchema: ZodType | undefined
    if (tool.inputSchema) {
      try {
        const jsonSchema = z.toJSONSchema(tool.inputSchema, { unrepresentable: 'any' }) as Record<string, unknown>
        const converted = jsonSchemaToZod(jsonSchema)
        safeSchema = (converted as z.ZodObject<any>).passthrough()
      } catch (error) {
        if (debug) {
          log(`Skipping tool ${tool.name} - schema conversion failed:`, error instanceof Error ? error.message : error)
        }
        continue
      }
    } else {
      safeSchema = z.object({}).passthrough()
    }

    const outputSchema = advertisedOutputZodSchema(tool)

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
          const correlationId = resolveCorrelationId(null)
          const startedAt = Date.now()

          if (debug) {
            log(`Calling tool: ${tool.name}`, JSON.stringify(toolArgs))
          }

          const audit = (
            outcome: McpAuditOutcome,
            errorCode: string | null,
            pendingActionIds: string[] | null = null,
            agentAuditIds: AgentToolAuditIds = resolveAgentToolAuditIds(tool)
          ) =>
            recordMcpToolCall(toolContext.container, {
              ...auditIdentity,
              ...agentAuditIds,
              toolName: tool.name,
              tenantId: toolContext.tenantId,
              organizationId: toolContext.organizationId,
              channel: 'mcp',
              mcpServer: 'dev',
              sessionKeyId: null,
              principal: 'api_key',
              outcome,
              errorCode,
              durationMs: Date.now() - startedAt,
              isMutation: isMutationTool(tool),
              pendingActionIds,
              correlationId,
              args: toolArgs,
            })

          const livePolicy = await resolveLiveToolMutationMode(toolContext.container, tool, {
            tenantId: toolContext.tenantId,
            organizationId: toolContext.organizationId,
            envConfig: exposureConfig,
          })
          if (!isToolExposed(tool, livePolicy.policy.envConfig, livePolicy.policy)) {
            await audit('denied', 'NOT_FOUND')
            return attachCorrelationMeta(
              {
                content: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify({ error: `Tool "${tool.name}" not found`, code: 'NOT_FOUND' }),
                  },
                ],
                isError: true,
              },
              correlationId
            )
          }

          let result: Awaited<ReturnType<typeof executeTool>>
          try {
            result = await executeTool(tool.name, toolArgs, toolContext, {
              channel: 'mcp',
              mutationMode: livePolicy.effectiveModeForExecutor,
              ...(livePolicy.explicitDirectMode ? { explicitDirectMode: true } : {}),
              requester: {
                userId: resolveAuditActorUserId(auditIdentity),
                apiKeyId: auditIdentity.apiKeyId,
              },
              correlationId,
            })
          } catch (error) {
            await audit('error', 'EXCEPTION')
            throw error
          }

          if (result.pendingApproval) {
            await audit(mapToolResultToAuditOutcome(result), null, [result.pendingApproval.pendingActionId])
            return attachCorrelationMeta(buildPendingApprovalMcpResponse(result), correlationId)
          }

          const toolResultValue = result.success ? result.result : undefined
          await audit(
            mapToolResultToAuditOutcome(result),
            result.errorCode ?? null,
            resolveAgentToolPendingActionIds(tool, toolResultValue),
            resolveAgentToolAuditIds(tool, toolResultValue)
          )

          if (!result.success) {
            log(`Tool error: ${result.error}`)
            return attachCorrelationMeta(
              {
                content: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify({ error: result.error, code: result.errorCode }),
                  },
                ],
                isError: true,
              },
              correlationId
            )
          }

          return attachCorrelationMeta(buildToolSuccessResponse(tool, result.result), correlationId)
        }
      )
      refusalAudit.markRegistered(tool.name)
    } catch (error) {
      if (debug) {
        log(`Skipping tool ${tool.name} - registration failed:`, error instanceof Error ? error.message : error)
      }
      continue
    }
  }

  refusalAudit.attach(server)
  return server
}

/**
 * Development MCP server for Claude Code integration.
 *
 * This server uses HTTP transport and authenticates via the
 * x-api-key header configured in .mcp.json file.
 *
 * Usage:
 *   yarn mcp:dev
 *
 * Configure in .mcp.json for Claude Code with HTTP transport.
 */
export type McpDevServerOptions = {
  exposureConfig?: McpExposureConfig
  cliArgs?: Record<string, unknown>
}

export async function runMcpDevServer(options: McpDevServerOptions = {}): Promise<void> {
  if (!options.exposureConfig) assertValidMcpExposureConfig(process.env, options.cliArgs ?? {})
  const exposureConfig = options.exposureConfig ?? resolveMcpExposureConfig(process.env, options.cliArgs ?? {})
  const apiKey = await getApiKeyFromMcpJson()
  const port = parseInt(process.env.MCP_DEV_PORT ?? '', 10) || DEFAULT_PORT
  // Loopback by default: exposing the dev server beyond loopback turns a leaked or
  // brute-forced API key into access scoped to that key's current ACL. Opt in explicitly
  // if the dev port genuinely needs to be reachable off-host (e.g. a Docker bridge).
  const host = resolveMcpHost(undefined, process.env.MCP_DEV_HOST)
  const debug = process.env.MCP_DEBUG === 'true'

  if (!apiKey) {
    log('Error: API key not found in .mcp.json')
    log('')
    log('To get an API key:')
    log('  1. Log into Open Mercato as an admin')
    log('  2. Go to Settings > API Keys')
    log('  3. Create a new key with the required permissions')
    log('')
    log('Then configure in .mcp.json:')
    log('  {')
    log('    "mcpServers": {')
    log('      "open-mercato": {')
    log('        "type": "http",')
    log('        "url": "http://localhost:3001/mcp",')
    log('        "headers": {')
    log('          "x-api-key": "omk_your_api_key_here"')
    log('        }')
    log('      }')
    log('    }')
    log('  }')
    process.exit(1)
  }

  log('Starting development MCP HTTP server...')

  // Create DI container
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const container = await createRequestContainer()

  // Authenticate the API key upfront
  log('Authenticating API key...')
  const authResult = await authenticateMcpRequest(apiKey, container)

  if (!authResult.success) {
    log(`Authentication failed: ${authResult.error}`)
    process.exit(1)
  }

  log(`Authenticated as: ${authResult.keyName}`)
  log(`Tenant: ${authResult.tenantId ?? '(global)'}`)
  log(`Organization: ${authResult.organizationId ?? '(none)'}`)
  log(`Super admin: ${authResult.isSuperAdmin}`)
  log(`Features: ${authResult.features.length > 0 ? authResult.features.join(', ') : '(none)'}`)

  // Load tools
  log('Loading tools...')
  await loadAllModuleTools()
  log(
    'MCP exposure config:',
    JSON.stringify(describeMcpExposureConfig(exposureConfig, Array.from(getToolRegistry().getTools().values())))
  )
  const directMutationWarning = buildDirectMutationModeWarning(
    exposureConfig,
    Array.from(getToolRegistry().getTools().values()),
  )
  if (directMutationWarning) {
    logger.warn(directMutationWarning)
  }
  const perToolNotice = buildMcpPerToolOverrideStartupNotice(exposureConfig)
  if (perToolNotice) {
    logger.info(perToolNotice)
  }

  // Generate and cache entity graph
  try {
    const { extractEntityGraph, cacheEntityGraph } = await import('./entity-graph')
    const { getOrm } = await import('@open-mercato/shared/lib/db/mikro')

    log('Generating entity relationship graph...')
    const orm = await getOrm()
    const graph = await extractEntityGraph(orm)
    cacheEntityGraph(graph)
    log(`Entity graph: ${graph.nodes.length} entities, ${graph.edges.length} relationships`)
  } catch (error) {
    log('Entity graph generation skipped:', error instanceof Error ? error.message : error)
  }

  // Pre-cache rich OpenAPI spec for Code Mode search tool (prefers runtime module registry over static JSON)
  try {
    const { loadRichOpenApiSpec } = await import('./api-endpoint-index')
    const spec = await loadRichOpenApiSpec()
    if (spec) {
      log('Rich OpenAPI spec cached for Code Mode (with requestBody schemas)')
    } else {
      log('OpenAPI spec not available')
    }
  } catch (error) {
    log('OpenAPI spec caching skipped:', error instanceof Error ? error.message : error)
  }

  // Index tools and entity schemas for search (if search service available)
  try {
    const searchService = container.resolve('searchService') as SearchService
    await indexToolsForSearch(searchService)

    // Index entity schemas for hybrid search
    try {
      const { getCachedEntityGraph } = await import('./entity-graph')
      const { indexEntitiesForSearch } = await import('./entity-index')
      const graph = getCachedEntityGraph()
      if (graph) {
        const { count } = await indexEntitiesForSearch(searchService, graph)
        if (count > 0) {
          log(`Indexed ${count} entity schemas for discovery`)
        }
      }
    } catch (entityError) {
      log('Entity schema indexing skipped:', entityError instanceof Error ? entityError.message : entityError)
    }
  } catch {
    log('Search indexing skipped (search service not available)')
  }

  // Generate a stable session ID for dev mode (enables session memory / caching)
  const { randomBytes } = await import('node:crypto')
  const devSessionId = 'dev_' + randomBytes(8).toString('hex')
  log(`Session ID: ${devSessionId} (stable for this server instance)`)

  const startupTenantId = authResult.tenantId

  let shuttingDown = false
  const activeRequests = new Set<() => Promise<void>>()

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`)

    // Health check endpoint
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        status: 'ok',
        mode: 'development',
        tools: getToolRegistry().listToolNames().length,
        tenant: startupTenantId,
        timestamp: new Date().toISOString(),
      }))
      return
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }

    // Extract and validate API key from header
    const headers: Record<string, string | undefined> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key] = Array.isArray(value) ? value[0] : value
    }

    const correlationId = resolveCorrelationId(headers[CORRELATION_ID_HEADER])
    const remoteAddress = req.socket?.remoteAddress ?? null

    const providedApiKey = extractApiKeyFromHeaders(headers)
    if (!providedApiKey) {
      logTransportAuthRejection({
        reason: 'api_key_missing',
        keyPrefix: null,
        remoteAddress,
        correlationId,
        mcpServer: 'dev',
      })
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'API key required (x-api-key header)' }))
      return
    }

    // Validate against the configured API key (constant-time; see isMatchingApiKey)
    if (!isMatchingApiKey(apiKey, providedApiKey)) {
      logTransportAuthRejection({
        reason: 'invalid_or_expired',
        keyPrefix: extractSafeApiKeyPrefix(providedApiKey),
        remoteAddress,
        correlationId,
        mcpServer: 'dev',
      })
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid API key' }))
      return
    }

    // Re-authenticate on every request so revocation, expiration, deletion, and ACL changes
    // take effect immediately without reusing the startup auth result.
    const authContainer = createPerRequestAuthContainer(container)
    let requestAuth: Awaited<ReturnType<typeof authenticateMcpRequest>>
    try {
      requestAuth = await authenticateMcpRequest(apiKey, authContainer)
    } catch (error) {
      if (shuttingDown || res.destroyed) {
        res.destroy()
        return
      }
      if (error instanceof ApiKeyVerificationRateLimitError) {
        logTransportAuthRejection({
          reason: 'throttled',
          keyPrefix: extractSafeApiKeyPrefix(providedApiKey),
          remoteAddress,
          correlationId,
          mcpServer: 'dev',
        })
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)),
          [API_KEY_VERIFICATION_THROTTLE_HEADER]: '1',
        })
        res.end(JSON.stringify({ error: 'API-key verification is temporarily rate limited' }))
        return
      }
      logger.error('MCP dev authentication lookup failed', { err: error })
      reportAiAssistantError(error, 'ai_assistant.mcp_dev_auth_lookup_failed')
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Service temporarily unavailable' },
          id: null,
        })
      )
      return
    }

    if (shuttingDown || res.destroyed) {
      res.destroy()
      return
    }

    if (!requestAuth.success) {
      if (requestAuth.error === 'Authentication failed') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Service temporarily unavailable' },
            id: null,
          })
        )
        return
      }
      logTransportAuthRejection({
        reason: 'invalid_or_expired',
        keyPrefix: extractSafeApiKeyPrefix(providedApiKey),
        remoteAddress,
        correlationId,
        mcpServer: 'dev',
      })
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid or expired API key' }))
      return
    }

    const toolContext = buildDevToolContext(requestAuth, container, apiKey, devSessionId)

    if (debug) {
      log(`Authenticated request (${req.method})`)
    }

    try {
      // Create server with the fresh per-request context (no session tokens needed)
      const runnableTools = await filterRunnableAgentTools(
        Array.from(getToolRegistry().getTools().values()),
        toolContext.container
      )
      if (shuttingDown || res.destroyed) {
        res.destroy()
        return
      }

      const listPolicy = await loadEffectiveMcpPolicyContext(authContainer, {
        tenantId: toolContext.tenantId,
        organizationId: toolContext.organizationId,
        envConfig: exposureConfig,
        bypassCache: false,
      })

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: req.method === 'POST',
      })
      const mcpServer = createDevMcpServer(
        toolContext,
        requestAuth.features,
        requestAuth.isSuperAdmin,
        debug,
        exposureConfig,
        {
          apiKeyId: requestAuth.keyId,
          apiKeySessionUserId: requestAuth.keySessionUserId ?? null,
          apiKeyCreatedBy: requestAuth.keyCreatedBy ?? null,
          sessionUserId: null,
        },
        runnableTools,
        listPolicy.policy,
      )

      let closing: Promise<void> | undefined
      const closeRequest = () => {
        closing ??= mcpServer.close().catch((error) => {
          reportAiAssistantError(error, 'ai_assistant.mcp_dev_request_close_failed')
        }).finally(() => {
          activeRequests.delete(closeRequest)
          if (debug) {
            log('Request completed, cleaned up')
          }
        })
        return closing
      }
      activeRequests.add(closeRequest)
      res.once('close', () => void closeRequest())

      await mcpServer.connect(transport)
      if (closing) return

      const body = req.method === 'POST' ? await parseJsonBody(req) : undefined
      if (!closing) await transport.handleRequest(req, res, body)
    } catch (error) {
      log('Error handling request:', error)
      if (!res.headersSent) {
        if (error instanceof Error && error.message === 'Request payload too large') {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Request payload too large (max 1MB)' }))
          return
        }

        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: `Internal server error: ${error instanceof Error ? error.message : String(error)}`,
            },
            id: null,
          })
        )
      }
    }
  })

  const toolCount = getToolRegistry().listToolNames().length

  log(`Tools registered: ${toolCount}`)
  log(`Endpoint: http://localhost:${port}/mcp`)
  log(`Health: http://localhost:${port}/health`)
  log(`Mode: Development (API key auth, no session tokens)`)
  if (!isLoopbackHost(host)) {
    log(`WARNING: binding to ${host} instead of loopback — this dev server authenticates callers with a single API key and grants that key's current permissions`)
  }

  return new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => {
      log(`Server listening on ${host}:${port}`)
      log('Ready for Claude Code connections')
    })

    const shutdown = async () => {
      if (shuttingDown) return
      shuttingDown = true
      log('Shutting down...')
      const closed = new Promise<void>((complete) => {
        httpServer.close(() => complete())
      })
      let deadline: NodeJS.Timeout | undefined
      await Promise.race([
        Promise.all([closed, ...Array.from(activeRequests, (closeRequest) => closeRequest())]),
        new Promise<void>((complete) => {
          deadline = setTimeout(() => {
            httpServer.closeAllConnections()
            complete()
          }, SHUTDOWN_GRACE_MS)
        }),
      ])
      clearTimeout(deadline)
      await closed
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      log('Server closed')
      resolve()
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })
}
