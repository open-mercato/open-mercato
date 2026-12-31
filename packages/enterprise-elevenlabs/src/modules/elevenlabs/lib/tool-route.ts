import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type {
  AgentExternalToolGateway,
  AgentExternalToolResult,
} from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/externalToolGateway'
import { ElevenLabsAgentBinding, ElevenLabsConversation } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID } from './constants'
import { acceptedSecrets, readElevenLabsCredentials, readRuntimeState, type ElevenLabsCredentialsStore } from './credentials'
import { constantTimeEquals } from './route-keys'
import { readConversationContext, type ServiceResolver } from './conversation-service'
import { buildToolIdempotencyKey, mapGatewayError, parseToolBody, type ToolRouteErrorCode } from './tool-call'

const logger = createLogger('elevenlabs').child({ component: 'tool-route' })

export const AGENT_EXTERNAL_TOOL_GATEWAY_KEY = 'agentExternalToolGateway'
const ROUTE_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/

export function isValidToolRouteKey(routeKey: string | null | undefined): boolean {
  return Boolean(routeKey && ROUTE_KEY_PATTERN.test(routeKey))
}

export type ToolRouteResult =
  | { status: 401; body: { ok: false; error: 'unauthorized' } }
  | { status: 429; response: Response }
  | { status: 200; body: { ok: true; result: unknown } | { ok: false; error: ToolRouteErrorCode } }

type IntegrationStateServiceLike = {
  isEnabled: (integrationId: string, scope: IntegrationScope) => Promise<boolean>
}

const UNAUTHORIZED: ToolRouteResult = { status: 401, body: { ok: false, error: 'unauthorized' } }

function refused(error: ToolRouteErrorCode): ToolRouteResult {
  return { status: 200, body: { ok: false, error } }
}

/** True when `presented` equals one of the accepted secrets. Every candidate is compared, in constant time. */
export function verifyToolSecret(presented: string | null, accepted: readonly string[]): boolean {
  if (!presented || accepted.length === 0) return false
  let matched = false
  for (const secret of accepted) {
    if (constantTimeEquals(presented, secret)) matched = true
  }
  return matched
}

/**
 * Synchronous server-tool execution (spec Flow 2). The route key selects the binding (and with it
 * the tenant); the tool secret is verified against that tenant's current and in-grace previous
 * secret before the body is trusted at all. The conversation is resolved by binding + the
 * server-set `conversation_id`; scope and subject come from the stored context, never from the
 * request. Everything after authentication answers HTTP 200 with a safe code the agent can speak.
 */
export async function handleToolCall(params: {
  container: ServiceResolver
  routeKey: string | null
  toolName: string | null
  presentedSecret: string | null
  readBody: () => Promise<unknown>
  now?: Date
  onAuthenticated?: (binding: { id: string; tenantId: string; organizationId: string; routeKey: string }) => Promise<Response | null>
}): Promise<ToolRouteResult> {
  const { container } = params
  const now = params.now ?? new Date()
  if (!params.routeKey || !ROUTE_KEY_PATTERN.test(params.routeKey)) return UNAUTHORIZED
  if (!params.presentedSecret) return UNAUTHORIZED

  const em = container.resolve<EntityManager>('em').fork()
  const binding = await findOneWithDecryption(em, ElevenLabsAgentBinding, { routeKey: params.routeKey, deletedAt: null })
  if (!binding) return UNAUTHORIZED
  const scope: IntegrationScope = { tenantId: binding.tenantId, organizationId: binding.organizationId }

  const store = container.resolve<ElevenLabsCredentialsStore>('integrationCredentialsService')
  const [credentials, runtime] = await Promise.all([readElevenLabsCredentials(store, scope), readRuntimeState(store, scope)])
  const accepted = acceptedSecrets(credentials.toolSecret, runtime.toolSecretPrevious, runtime.toolSecretRotatedAt, now)
  if (!verifyToolSecret(params.presentedSecret, accepted)) {
    logger.warn('server-tool call with an invalid tool secret', { bindingId: binding.id })
    return UNAUTHORIZED
  }

  if (params.onAuthenticated) {
    const limited = await params.onAuthenticated({
      id: binding.id,
      tenantId: binding.tenantId,
      organizationId: binding.organizationId,
      routeKey: binding.routeKey,
    })
    if (limited) return { status: 429, response: limited }
  }

  if (!params.toolName || !TOOL_NAME_PATTERN.test(params.toolName)) return refused('not_allowed')
  const toolName = params.toolName

  const stateService = container.resolve<IntegrationStateServiceLike>('integrationStateService')
  if (!binding.isActive || !(await stateService.isEnabled(ELEVENLABS_INTEGRATION_ID, scope))) return refused('unavailable')

  let rawBody: unknown
  try {
    rawBody = await params.readBody()
  } catch {
    return refused('invalid_arguments')
  }
  const body = parseToolBody(rawBody)
  if (!body.ok) return refused('invalid_arguments')

  const conversation = await findOneWithDecryption(
    em,
    ElevenLabsConversation,
    {
      bindingId: binding.id,
      remoteConversationId: body.remoteConversationId,
      tenantId: binding.tenantId,
      organizationId: binding.organizationId,
    },
    undefined,
    scope,
  )
  if (!conversation || !conversation.agentRunId) return refused('not_allowed')
  if (conversation.status !== 'in_progress' || conversation.deadlineAt.getTime() <= now.getTime()) return refused('expired')

  const context = readConversationContext(conversation)
  const subject = context.subject ? { entityType: context.subject.entityType, id: context.subject.id } : null
  let gateway: AgentExternalToolGateway
  try {
    gateway = container.resolve<AgentExternalToolGateway>(AGENT_EXTERNAL_TOOL_GATEWAY_KEY)
  } catch (error) {
    logger.warn('agentExternalToolGateway is not registered', { err: error instanceof Error ? error.message : String(error) })
    return refused('unavailable')
  }

  let result: AgentExternalToolResult
  try {
    result = await gateway.execute({
      runId: conversation.agentRunId,
      toolName,
      args: body.args,
      allowedTools: [...(binding.allowedTools ?? [])],
      idempotencyKey: buildToolIdempotencyKey(body.remoteConversationId, toolName, body.args, now),
      scope: { tenantId: conversation.tenantId, organizationId: conversation.organizationId, subject },
    })
  } catch (error) {
    logger.warn('server-tool execution failed', { toolName, err: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.tool_call_failed', attributes: { toolName } })
    return refused('unavailable')
  }
  if (result.ok) return { status: 200, body: { ok: true, result: result.result } }
  return refused(mapGatewayError(result.error))
}
