import { NextResponse } from 'next/server'
import { attachmentStorageErrorSchema } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveCorrelationId, CORRELATION_ID_HEADER } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-audit'
import { agentRunRequestSchema } from '../../../../../data/validators'
import type { AgentRunCtx, AgentRuntimeService } from '../../../../../lib/runtime/agentRuntime'
import { invokeDeniedBody, invokeDeniedErrorSchema } from '../../../../../lib/access/invokeDenial'
import { enforcePublicEndpointRateLimit } from '../../../../../lib/guardrails/publicEndpointRateLimit'
import { readVerifiedAgentTokenClaims, verifyAgentToken } from '../../../../../lib/identity/agentTokenService'
import {
  agentAttachmentErrorSchema,
  agentDefinitionStaleErrorSchema,
  agentRunErrorResponse,
  agentRunErrorSchema,
  agentRunSuccessResponse,
  agentRunSuccessResponseSchema,
  createRunIdObserver,
  callSettingsUnsupportedErrorSchema,
  runtimeUnsupportedErrorSchema,
  guardrailBlockedErrorSchema,
  runtimeOverrideDisabledErrorSchema,
  modelUnavailableErrorSchema,
  providerModelUnavailableErrorSchema,
  parseAgentRunRequest,
  unclassifiedErrorSchema,
  outcomeSchemaRejectedErrorSchema,
} from '../../../../../lib/runtime/agentRunHttp'

/**
 * The agent-token door (agent invocation access spec §E): an EXTERNAL agent runs
 * one agent with its own `aud=agent` Bearer token instead of a staff session, so
 * it sets `requireAuth: false`. The route is invisible (404) unless
 * `OM_AGENT_API_ENABLED` is on. Rate-limited per client IP BEFORE token
 * verification, which re-loads the delegation grant on every request (immediate
 * revocation). Any token failure is one minimal 401. The run executes with the
 * token principal as invoker and `runAs`, so the target agent's
 * `requiredFeatures` are checked against the principal's role by the runtime.
 */
export const metadata = {
  POST: { requireAuth: false },
}

const AGENT_API_ENABLED_ENV = 'OM_AGENT_API_ENABLED'
const AGENT_API_RUN_SCOPE = 'agent_orchestrator.agents.run'

const agentApiRunRateLimitConfig = readEndpointRateLimitConfig('AGENT_ORCH_AGENT_API_RUN', {
  points: 30,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'agent_orchestrator:agent_api_run',
})

const unauthorizedErrorSchema = z.object({ error: z.literal('unauthorized') })

function isAgentApiEnabled(): boolean {
  return parseBooleanWithDefault(process.env[AGENT_API_ENABLED_ENV], false)
}

function readBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header)
  return match ? match[1] : null
}

function grantsAgentRun(scopes: string[], agentId: string): boolean {
  return scopes.includes(AGENT_API_RUN_SCOPE) || scopes.includes(`agent:${agentId}`)
}

function unauthorized(): NextResponse {
  return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
}

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, ctx: RouteContext) {
  if (!isAgentApiEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const container = await createRequestContainer()
  const token = readBearerToken(req)
  const rateLimited = await enforcePublicEndpointRateLimit(container, req, agentApiRunRateLimitConfig, {
    resolveFallbackKey: () => {
      if (!token || token.length > 8192) return null
      const claims = readVerifiedAgentTokenClaims(token)
      return claims ? `principal:${claims.tenantId}:${claims.organizationId}:${claims.sub}` : null
    },
  })
  if (rateLimited) return rateLimited

  if (!token) return unauthorized()
  const verified = await verifyAgentToken(container, token)
  if (!verified) return unauthorized()

  const { id } = await ctx.params
  if (!grantsAgentRun(verified.scopes, id)) {
    return NextResponse.json(invokeDeniedBody({ agentId: id }), { status: 403 })
  }

  const body = await readJsonSafe(req, {})
  const parsed = parseAgentRunRequest(body)
  if (!parsed.ok) return parsed.response
  if (parsed.lifecycle === 'draft') {
    return NextResponse.json(
      {
        error: 'Draft agent runs are not allowed via agent tokens',
        code: 'agent_definition_draft_not_allowed',
      },
      { status: 403 },
    )
  }

  const { claims } = verified
  const tenantId = claims.tenantId
  const organizationId = claims.organizationId

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId, organizationId, userId: claims.sub },
    input: {
      resourceKind: 'agent_orchestrator.agent_run',
      resourceId: id,
      operation: 'create',
      mutationPayload: { input: parsed.input, ...(parsed.callSettings ? { callSettings: parsed.callSettings } : {}) },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const guarded = guardResult.modifiedPayload ? parseAgentRunRequest(guardResult.modifiedPayload) : parsed
  if (!guarded.ok) return guarded.response
  if (guarded.lifecycle === 'draft') {
    return NextResponse.json(
      {
        error: 'Draft agent runs are not allowed via agent tokens',
        code: 'agent_definition_draft_not_allowed',
      },
      { status: 403 },
    )
  }

  const runIdObserver = createRunIdObserver()
  const runCtx: AgentRunCtx = {
    tenantId,
    organizationId,
    userId: claims.sub,
    invoker: {
      kind: 'agent_token',
      agentUserId: claims.sub,
      onBehalfOfUserId: claims.obo ?? null,
      grantId: claims.grantId,
    },
    runAs: {
      agentPrincipalId: verified.agentPrincipalId,
      agentUserId: claims.sub,
      onBehalfOfUserId: claims.obo ?? null,
    },
    entryPoint: 'agent_api',
    correlationId: resolveCorrelationId(req.headers.get(CORRELATION_ID_HEADER)),
    onRunPersisted: runIdObserver.onRunPersisted,
    abortSignal: req.signal,
    ...(guarded.callSettings ? { callSettings: guarded.callSettings } : {}),
  }

  let result: unknown
  try {
    const agentRuntime = container.resolve('agentRuntime') as AgentRuntimeService
    result = await agentRuntime.run(id, guarded.input, runCtx)
  } catch (err) {
    return agentRunErrorResponse(err, id, runIdObserver.runId(), { exposeReason: false })
  }

  await guardResult.runAfterSuccess()

  return agentRunSuccessResponse(container, result, runIdObserver.runId(), { tenantId, organizationId })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Run an agent with an agent token',
  methods: {
    POST: {
      summary: 'Run one agent as an external agent principal',
      description:
        'The agent-token door. Disabled (404) unless OM_AGENT_API_ENABLED is on. Accepts only `Authorization: Bearer <agent access token>` minted by POST /identity/token; the delegation grant is re-checked on every request, so a revoked grant fails on the next call. The token scope must contain `agent_orchestrator.agents.run` or `agent:<id>`, and the target agent\'s required features are checked against the agent principal\'s role. Tenant and organization come from the token, never the request. The run executes as the agent principal on behalf of the delegating human. Request, response and run error contract match POST /agents/{id}/run.',
      requestBody: {
        contentType: 'application/json',
        schema: agentRunRequestSchema,
        description: 'Agent input payload (shape is agent-specific) plus optional `callSettings`, with the same limits as POST /agents/{id}/run.',
      },
      responses: [
        {
          status: 200,
          description: 'Typed AgentResult + { runId, proposalId, integrity }',
          schema: agentRunSuccessResponseSchema,
        },
      ],
      errors: [
        {
          status: 400,
          description: '`callSettings` sent to an agent declaring `allowRuntimeOverride: false` (`code: "runtime_override_disabled"`)',
          schema: runtimeOverrideDisabledErrorSchema,
        },
        {
          status: 401,
          description: 'Missing, invalid, expired or revoked agent token (minimal body, no detail)',
          schema: unauthorizedErrorSchema,
        },
        {
          status: 403,
          description:
            'The token scope does not cover this agent, the agent principal may not invoke it (`code: "agent_invoke_denied"`), or attachment access is denied (`code: "agent_attachment_access_denied"`)',
          schema: z.union([agentRunErrorSchema, invokeDeniedErrorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 404,
          description: 'The agent API is disabled, the agent id is unknown, or an attachment was not found',
          schema: z.union([agentRunErrorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 422,
          description:
            'Invalid input or `callSettings`, invalid model output, run wall-clock timeout, `callSettings` the agent\'s runtime cannot apply (`code: "agent_call_settings_unsupported"`), an unsupported runtime contract (`code: "agent_runtime_unsupported"`), a native attachment validation/capability failure (`code: "agent_attachment_*"`), or a runtime guardrail block (`code: "guardrail_blocked"`)',
          schema: z.union([agentRunErrorSchema, guardrailBlockedErrorSchema, callSettingsUnsupportedErrorSchema, runtimeUnsupportedErrorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 429,
          description: 'Too many requests from this client IP, or agent run capacity exhausted; includes Retry-After',
          schema: z.union([rateLimitErrorSchema, agentRunErrorSchema]),
        },
        {
          status: 500,
          description:
            'The run failed for a reason this route does not classify (`code: "agent_run_failed"`), or the LLM provider rejected the agent output schema (`code: "outcome_schema_rejected"`)',
          schema: z.union([unclassifiedErrorSchema, outcomeSchemaRejectedErrorSchema]),
        },
        {
          status: 503,
          description:
            'No usable LLM provider, stale UI-defined agent reference (`code: "agent_definition_stale_reference"`), the rate limiter is unavailable, attachment storage configuration is rejected (`ATTACHMENT_STORAGE_CONFIGURATION_INVALID`), or attachment streaming / service is unavailable',
          schema: z.union([
            modelUnavailableErrorSchema,
            providerModelUnavailableErrorSchema,
            agentDefinitionStaleErrorSchema,
            rateLimitErrorSchema,
            attachmentStorageErrorSchema,
            agentAttachmentErrorSchema,
          ]),
        },
        {
          status: 504,
          description: 'Attachment access verification timed out (`code: "agent_attachment_access_timeout"`)',
          schema: agentAttachmentErrorSchema,
        },
      ],
    },
  },
}
