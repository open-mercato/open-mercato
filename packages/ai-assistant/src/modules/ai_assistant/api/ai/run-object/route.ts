import { validateChatUploads } from '../../../lib/chat-attachment-access'
import { checkAiChatRateLimit } from '../../../lib/rate-limit'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { NoObjectGeneratedError, NoOutputGeneratedError, type UIMessage } from 'ai'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAiRequestAuth, getAiRequestContainer } from '../../request-scope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getAgent, loadAgentRegistry } from '../../../lib/agent-registry'
import { checkAgentPolicy, type AgentPolicyDenyCode } from '../../../lib/agent-policy'
import { runAiAgentObject } from '../../../lib/agent-runtime'
import { AgentPolicyError } from '../../../lib/agent-tools'
import { StoredAiBaseUrlNotAllowlistedError } from '../../../lib/baseurl-allowlist'
import { AiModelFactoryError } from '../../../lib/model-factory'
import { aiAgentHttpCallSettingsSchema } from '../../../lib/agent-call-contract'
import { CORRELATION_ID_HEADER, resolveCorrelationId } from '../../../lib/mcp-audit'
import { reportAiAssistantError } from '../../../lib/report-ai-assistant-error'
import {
  isAiAgentDispatchDeniedError,
  resolveAiAgentRunDispatcher,
  resolveDispatchOwner,
  type AiAgentRunDispatchCaller,
  type AiAgentRunDispatcher,
} from '../../../lib/agent-run-dispatcher'
import { resolveToolPrincipalIds } from '../../../lib/api-key-principal'
import { resolveAttachmentAllowedOrganizationIds } from '../../../lib/attachment-parts'

const logger = createLogger('ai_assistant')

const MAX_MESSAGES = 100

const DISPATCH_TIMEOUT_MS = 120_000

const agentIdPattern = /^[a-z0-9_]+\.[a-z0-9_]+$/

const agentIdSchema = z
  .string()
  .regex(agentIdPattern, 'agent must match "<module>.<agent>" (lowercase, digits, underscores only)')

const chatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string(),
})

const pageContextSchema = z
  .object({
    pageId: z.string().optional(),
    entityType: z.string().optional(),
    recordId: z.string().optional(),
  })
  .strip()

const runObjectRequestSchema = z.object({
  agent: agentIdSchema,
  messages: z
    .array(chatMessageSchema)
    .min(1, 'messages must contain at least one message')
    .max(MAX_MESSAGES, `messages must contain at most ${MAX_MESSAGES} entries`),
  attachmentIds: z.array(z.string().uuid()).max(20).optional(),
  pageContext: pageContextSchema.optional(),
  modelOverride: z.string().optional(),
  callSettings: aiAgentHttpCallSettingsSchema.optional(),
})

const runObjectResponseSchema = z.object({
  runId: z.string().uuid().nullable(),
  agentRunId: z.string().nullable().optional(),
  object: z.unknown(),
  finishReason: z.string().optional(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
    })
    .optional(),
})

export type AiRunObjectRequest = z.infer<typeof runObjectRequestSchema>

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Run an AI agent in structured-output (object) mode',
  methods: {
    POST: {
      operationId: 'aiAssistantRunObject',
      summary: 'Run an object-mode AI agent and return the generated object',
      description:
        'Invokes `runAiAgentObject` server-side for the registered AI agent identified by `agent` ' +
        '(matching "<module>.<agent>"). Enforces the same `requiredFeatures`, tool whitelisting, ' +
        'mutationPolicy, and attachment media-type policy as the chat dispatcher, but additionally ' +
        'requires the agent to declare `executionMode: "object"`. Returns the generated object in ' +
        'a single JSON response (no streaming). Agents owned by a registered agent run dispatcher ' +
        '(for example agent orchestrator agents) are delegated to it: the response then carries ' +
        '`runId: null` and the dispatcher run id in `agentRunId`. Dispatched agents do not accept ' +
        '`attachmentIds`, `pageContext`, or `modelOverride`; a request setting any of them is rejected ' +
        'with 422 `dispatch_option_unsupported`.',
      requestBody: {
        contentType: 'application/json',
        description:
          'Object-mode dispatch payload. `agent` and `messages` are required; `attachmentIds`, `pageContext`, `modelOverride`, and `callSettings` are optional. Unknown `callSettings` keys (including `providerOptions`) and values outside the documented caps (temperature 0–2, topP 0–1, topK 1–1000, maxOutputTokens 1–32768, at most 4 stopSequences of up to 64 characters, penalties -2–2) are rejected with 400.',
        schema: runObjectRequestSchema,
      },
      responses: [
        {
          status: 200,
          description:
            'Object-mode run completed; response body contains `{ runId, object, usage?, finishReason? }`, plus `agentRunId` (with `runId: null`) when a dispatcher ran the agent.',
          mediaType: 'application/json',
          schema: runObjectResponseSchema,
        },
      ],
      errors: [
        {
          status: 400,
          description: 'Malformed payload, message cap exceeded, `callSettings` sent to an agent declaring ' +
            '`allowRuntimeOverride: false` (`runtime_override_disabled`), or a selected saved endpoint outside ' +
            'the allowlist (`baseurl_not_allowlisted`).',
        },
        { status: 401, description: 'Unauthenticated caller.' },
        { status: 403, description: 'Caller lacks agent-level or tool-level required features.' },
        { status: 404, description: 'Unknown agent id.' },
        { status: 409, description: 'Agent/tool/execution-mode policy violation, or no principal to run a dispatched agent as.' },
        { status: 422, description: 'Agent does not support object-mode execution, or a dispatched agent received an unsupported option (`dispatch_option_unsupported`).' },
        { status: 500, description: 'Internal runtime failure.' },
        { status: 502, description: 'The model answered, but its answer did not match the agent\'s output schema, or the tool loop ended without a final answer (`structured_output_invalid`). Retrying may succeed.' },
        { status: 503, description: 'No usable LLM provider is configured for this deployment (`no_provider_configured` / `api_key_missing`), or attachment storage/service is unavailable.' },
        { status: 504, description: 'Attachment access verification timed out (`agent_attachment_access_timeout`).' },
      ],
    },
  },
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['ai_assistant.view'] },
}

function jsonError(
  status: number,
  message: string,
  code: string,
  extra?: Record<string, unknown>,
): NextResponse {
  return NextResponse.json({ error: message, code, ...(extra ?? {}) }, { status })
}

function statusForDenyCode(code: AgentPolicyDenyCode): number {
  switch (code) {
    case 'agent_unknown':
      return 404
    case 'agent_features_denied':
    case 'tool_features_denied':
      return 403
    case 'execution_mode_not_supported':
      return 422
    case 'tool_not_whitelisted':
    case 'tool_unknown':
    case 'mutation_blocked_by_readonly':
    case 'mutation_blocked_by_policy':
      return 409
    case 'attachment_type_not_accepted':
    case 'runtime_override_disabled':
      return 400
    default:
      return 409
  }
}

type StructuredOutputFailure = { errorName: string; finishReason: string | null }

function findStructuredOutputFailure(error: unknown): StructuredOutputFailure | null {
  const candidates = [error, error instanceof Error ? error.cause : undefined]
  for (const candidate of candidates) {
    if (NoObjectGeneratedError.isInstance(candidate)) {
      return { errorName: candidate.name, finishReason: candidate.finishReason ?? null }
    }
    if (NoOutputGeneratedError.isInstance(candidate)) {
      return { errorName: candidate.name, finishReason: null }
    }
  }
  return null
}

type RunObjectAuth = NonNullable<Awaited<ReturnType<typeof getAiRequestAuth>>>

type RunObjectMessage = z.infer<typeof chatMessageSchema>

function buildDispatchInput(messages: RunObjectMessage[]): unknown {
  if (messages.length === 1 && messages[0].role === 'user') return messages[0].content
  return messages
}

function buildDispatchCaller(
  auth: RunObjectAuth,
  acl: { features: string[]; isSuperAdmin: boolean },
): AiAgentRunDispatchCaller | null {
  if (!auth.tenantId || !auth.orgId) return null
  const apiKeyId = auth.isApiKey ? (auth.keyId ?? null) : null
  const userId = auth.isApiKey ? (auth.userId ?? null) : auth.sub
  if (!apiKeyId && !userId) return null
  return {
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    userId,
    apiKeyId,
    features: acl.features,
    isSuperAdmin: acl.isSuperAdmin,
  }
}

function hasUnsupportedDispatchOption(body: AiRunObjectRequest): boolean {
  return Boolean(body.attachmentIds?.length) || body.pageContext !== undefined || Boolean(body.modelOverride)
}

function unsupportedDispatchOptionResponse(): NextResponse {
  return jsonError(422, 'This agent does not support the requested options.', 'dispatch_option_unsupported')
}

function principalMissingResponse(): NextResponse {
  return jsonError(409, 'No principal is available to run this agent.', 'agent_principal_missing')
}

function attachmentErrorResponse(
  error: { httpStatus?: number; detailCode?: string },
  context?: { agentId: string; rawError: unknown },
): NextResponse {
  const status =
    error.httpStatus === 403 ||
    error.httpStatus === 404 ||
    error.httpStatus === 422 ||
    error.httpStatus === 503 ||
    error.httpStatus === 504
      ? error.httpStatus
      : 422
  if (status >= 500 && context) {
    logger.error('Dispatched agent attachment dependency error', {
      agentId: context.agentId,
      httpStatus: status,
      detailCode: error.detailCode ?? 'agent_attachment_error',
    })
    reportAiAssistantError(context.rawError, 'ai_assistant.run_object_attachment_error', {
      agentId: context.agentId,
      httpStatus: status,
      detailCode: error.detailCode ?? 'agent_attachment_error',
    })
  }
  const message =
    status === 403
      ? 'Access to one or more attachments is denied.'
      : status === 404
        ? 'One or more attachments could not be found.'
        : status === 503
          ? 'Attachment storage is temporarily unavailable.'
          : status === 504
            ? 'Attachment access verification timed out.'
            : 'The requested attachment input is invalid or unsupported.'
  return jsonError(status, message, error.detailCode ?? 'agent_attachment_error')
}

async function dispatchRunObject(params: {
  dispatcher: AiAgentRunDispatcher
  agentId: string
  body: AiRunObjectRequest
  auth: RunObjectAuth
  acl: { features: string[]; isSuperAdmin: boolean }
  knownLocally: boolean
  correlationId: string
  signal: AbortSignal
}): Promise<NextResponse> {
  const { dispatcher, agentId, body, auth, acl, knownLocally, correlationId, signal } = params
  if (knownLocally) {
    const decision = checkAgentPolicy({
      agentId,
      authContext: { userFeatures: acl.features, isSuperAdmin: acl.isSuperAdmin },
      requestedExecutionMode: 'object',
      attachmentMediaTypes: undefined,
    })
    if (!decision.ok) {
      return jsonError(statusForDenyCode(decision.code), decision.message, decision.code)
    }
  }
  if (!(await dispatcher.isAvailable(agentId))) {
    return jsonError(404, `Agent "${agentId}" is not registered.`, 'agent_unknown')
  }
  if (hasUnsupportedDispatchOption(body)) {
    return unsupportedDispatchOptionResponse()
  }
  const caller = buildDispatchCaller(auth, acl)
  if (!caller) return principalMissingResponse()
  try {
    const dispatched = await dispatcher.runObject({
      agentId,
      input: buildDispatchInput(body.messages),
      caller,
      channel: 'run-object',
      via: 'route',
      correlationId,
      ...(body.callSettings ? { callSettings: body.callSettings } : {}),
      timeoutMs: DISPATCH_TIMEOUT_MS,
      signal,
    })
    return NextResponse.json({
      runId: null,
      agentRunId: dispatched.agentRunId,
      object: dispatched.result,
      finishReason: dispatched.finishReason ?? undefined,
      usage: dispatched.usage,
    })
  } catch (error) {
    if (isAiAgentDispatchDeniedError(error)) {
      if (error.code === 'agent_principal_missing') return principalMissingResponse()
      if (error.code === 'agent_call_settings_unsupported') return unsupportedDispatchOptionResponse()
      if (error.code === 'agent_attachment_error') {
        return attachmentErrorResponse(error, { agentId, rawError: error })
      }
      return jsonError(403, 'Access to this agent is denied.', 'agent_features_denied')
    }
    throw error
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  const auth = await getAiRequestAuth(req)
  if (!auth) {
    return jsonError(401, 'Unauthorized', 'unauthenticated')
  }

  let parsedBody: unknown
  try {
    parsedBody = await req.json()
  } catch {
    return jsonError(400, 'Request body must be valid JSON.', 'validation_error')
  }

  const bodyResult = runObjectRequestSchema.safeParse(parsedBody)
  if (!bodyResult.success) {
    return jsonError(400, 'Invalid request body.', 'validation_error', {
      issues: bodyResult.error.issues,
    })
  }

  try {
    await loadAgentRegistry()

    const container = await getAiRequestContainer(req)
    const limited = await checkAiChatRateLimit({ req, container, userId: auth.sub, tenantId: auth.tenantId })
    if (limited) return limited
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
    })

    const agentId = bodyResult.data.agent
    const correlationId = resolveCorrelationId(req.headers.get(CORRELATION_ID_HEADER))
    const dispatcher = resolveAiAgentRunDispatcher(container)
    const knownLocally = Boolean(getAgent(agentId))
    if (dispatcher && (await resolveDispatchOwner(dispatcher, agentId, { knownLocally }))) {
      return await dispatchRunObject({
        dispatcher,
        agentId,
        body: bodyResult.data,
        auth,
        acl,
        knownLocally,
        correlationId,
        signal: req.signal,
      })
    }

    const attachmentMediaTypes = await validateChatUploads(container, auth, bodyResult.data.attachmentIds)
    if (!attachmentMediaTypes) {
      const { t } = await resolveTranslations()
      return jsonError(403, t('ai_assistant.errors.attachmentAccessDenied'), 'attachment_access_denied')
    }

    const decision = checkAgentPolicy({
      agentId: bodyResult.data.agent,
      authContext: {
        userFeatures: acl.features,
        isSuperAdmin: acl.isSuperAdmin,
      },
      requestedExecutionMode: 'object',
      attachmentMediaTypes,
    })

    if (!decision.ok) {
      return jsonError(statusForDenyCode(decision.code), decision.message, decision.code)
    }

    const principalIds = await resolveToolPrincipalIds(container, auth)
    const allowedOrganizationIds = await resolveAttachmentAllowedOrganizationIds({
      container,
      tenantId: auth.tenantId ?? null,
      organizationId: auth.orgId ?? null,
      userId: auth.sub,
      principalApiKeyId: principalIds?.principalApiKeyId ?? null,
      isSuperAdmin: acl.isSuperAdmin,
      requiredFeatures: ['ai_assistant.view', ...(decision.agent.requiredFeatures ?? [])],
    })

    const result = await runAiAgentObject({
      abortSignal: req.signal,
      agentId: bodyResult.data.agent,
      input: bodyResult.data.messages as unknown as UIMessage[],
      attachmentIds: bodyResult.data.attachmentIds,
      pageContext: bodyResult.data.pageContext,
      requestOverride: bodyResult.data.modelOverride ? { modelId: bodyResult.data.modelOverride } : undefined,
      callSettings: bodyResult.data.callSettings,
      trace: {
        channel: 'run-object',
        correlationId,
      },
      authContext: {
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
        ...(allowedOrganizationIds !== undefined ? { allowedOrganizationIds } : {}),
        userId: auth.sub,
        ...(principalIds ?? {}),
        features: acl.features,
        isSuperAdmin: acl.isSuperAdmin,
      },
      container,
    })

    if (result.mode !== 'generate') {
      return jsonError(
        422,
        'Streaming object-mode is not supported by the run-object HTTP route; agent must use generate mode.',
        'execution_mode_not_supported',
      )
    }

    return NextResponse.json({
      runId: result.runId,
      object: result.object,
      finishReason: result.finishReason,
      usage: result.usage,
    })
  } catch (error) {
    if (error instanceof AgentPolicyError) {
      return jsonError(statusForDenyCode(error.code), error.message, error.code)
    }
    if (error instanceof StoredAiBaseUrlNotAllowlistedError) {
      const { t } = await resolveTranslations()
      return jsonError(400, t('ai_assistant.errors.savedBaseUrlNotAllowed'), error.code)
    }
    if (error instanceof AiModelFactoryError) {
      return jsonError(503, 'No LLM provider is configured for this deployment.', error.code)
    }
    const structuredOutputFailure = findStructuredOutputFailure(error)
    if (structuredOutputFailure) {
      const agentId = bodyResult.data.agent
      const { errorName, finishReason } = structuredOutputFailure
      logger.warn('AI Run Object — model answer did not match the output schema', {
        agentId,
        errorName,
        finishReason,
      })
      reportAiAssistantError(
        new Error(`[internal] run-object structured output invalid (${errorName})`),
        'ai_assistant.run_object_output_invalid',
        { agentId, errorName },
      )
      const { t } = await resolveTranslations()
      return jsonError(
        502,
        t('ai_assistant.errors.structuredOutputInvalid'),
        'structured_output_invalid',
      )
    }
    logger.error('AI Run Object — Dispatch failure', { err: error })
    reportAiAssistantError(error, 'ai_assistant.run_object_dispatch_failed')
    return jsonError(500, 'Agent object dispatch failed.', 'internal_error')
  }
}
