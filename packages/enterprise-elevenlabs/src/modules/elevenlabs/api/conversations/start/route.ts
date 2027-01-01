import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AgentRunCtx, AgentRuntimeService } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/agentRuntime'
import { invokerFromAuth } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/access/invokeDenial'
import { agentRunErrorResponse } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/agentRunHttp'
import { ElevenLabsAgentBinding, ElevenLabsConversation } from '../../../data/entities'
import { CONVERSATION_RESOURCE_KIND } from '../../../commands/conversations'
import { reissueLink, type ServiceResolver } from '../../../lib/conversation-service'
import { isElevenLabsRunnerError, voiceConversationInputSchema } from '../../../lib/runtime-runner'
import { assertExplicitBodyScopeMatches } from '../../../lib/authorizedOrgScope'
import { handleElevenLabsRouteError, jsonError, resolveElevenLabsRouteContext } from '../../../lib/route-context'
import { conversationStatusSchema, ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.conversations.start'] },
}

const startBodySchema = z.intersection(
  voiceConversationInputSchema,
  z.object({ channel: z.literal('browser').optional() }),
)

type PendingRunResult = { kind: 'pending'; runId: string; externalRunId: string; expiresAt: string }

function isPendingResult(value: unknown): value is PendingRunResult {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return record.kind === 'pending' && typeof record.runId === 'string' && typeof record.externalRunId === 'string'
}

/**
 * Starts a voice conversation outside workflows (test calls, external apps). Runs the binding's AO
 * agent, which hands the run to the ElevenLabs runner; the run waits in `waiting_external`. For a
 * `link` invitee the single-use accept token is returned once, here.
 */
export async function POST(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const rawBody = (await readJsonSafe<unknown>(req, {})) ?? {}
  try {
    assertExplicitBodyScopeMatches(rawBody, ctx.scope, ctx.translate)
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'conversation_start')
  }
  const parsed = startBodySchema.safeParse(rawBody)
  if (!parsed.success) {
    return jsonError(400, 'invalid_payload', ctx.translate('elevenlabs.errors.invalidPayload', 'Invalid request payload.'), {
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    })
  }
  const { channel: _channel, ...input } = parsed.data
  const em = ctx.em.fork()
  const binding = await findOneWithDecryption(
    em,
    ElevenLabsAgentBinding,
    input.bindingId
      ? { id: input.bindingId, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId, deletedAt: null }
      : { key: input.bindingKey!, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId, deletedAt: null },
    undefined,
    ctx.scope,
  )
  if (!binding) {
    return jsonError(404, 'binding_not_found', ctx.translate('elevenlabs.errors.bindingNotFound', 'Binding not found'))
  }
  if (!binding.isActive) {
    return jsonError(409, 'binding_unavailable', ctx.translate('elevenlabs.errors.bindingUnavailable', 'This voice agent binding is not active.'))
  }

  const guarded = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { userId: ctx.auth.sub, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId },
    input: {
      resourceKind: CONVERSATION_RESOURCE_KIND,
      resourceId: binding.id,
      operation: 'create',
      mutationPayload: { bindingId: binding.id, inviteeKind: input.invitee?.kind ?? null },
    },
  })
  if (!guarded.ok) return guarded.response

  let runId: string | null = null
  const runCtx: AgentRunCtx = {
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    userId: ctx.auth.sub,
    invoker: invokerFromAuth(ctx.auth),
    entryPoint: 'run_api',
    onRunPersisted: (persistedRunId) => {
      runId ??= persistedRunId
    },
  }
  let result: unknown
  try {
    const agentRuntime = ctx.container.resolve('agentRuntime') as AgentRuntimeService
    result = await agentRuntime.run(binding.aoAgentId, { ...input, bindingId: binding.id, bindingKey: undefined }, runCtx)
  } catch (error) {
    if (isElevenLabsRunnerError(error)) {
      const status = error.code === 'binding_not_found' ? 404 : 400
      return jsonError(status, error.code, ctx.translate('elevenlabs.errors.conversationStartFailed', 'The voice conversation could not be started.'))
    }
    if (isCrudHttpError(error)) {
      return handleElevenLabsRouteError(error, ctx.translate, 'conversation_start')
    }
    return agentRunErrorResponse(error, binding.aoAgentId, runId)
  }
  if (!isPendingResult(result)) {
    return jsonError(502, 'unexpected_result', ctx.translate('elevenlabs.errors.internal', 'Something went wrong. Try again.'))
  }

  try {
    const conversation = await findOneWithDecryption(
      em,
      ElevenLabsConversation,
      { id: result.externalRunId, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId },
      undefined,
      ctx.scope,
    )
    if (!conversation) {
      return jsonError(500, 'internal_error', ctx.translate('elevenlabs.errors.internal', 'Something went wrong. Try again.'))
    }
    let linkToken: string | null = null
    if (conversation.inviteeKind === 'link') {
      const link = await reissueLink(ctx.container as unknown as ServiceResolver, conversation)
      linkToken = link.ok ? link.linkToken : null
    }
    await guarded.runAfterSuccess()
    return NextResponse.json(
      {
        ok: true,
        id: conversation.id,
        status: conversation.status,
        runId: result.runId,
        bindingId: binding.id,
        inviteeKind: conversation.inviteeKind,
        ringDeadline: conversation.deadlineAt.toISOString(),
        expiresAt: result.expiresAt,
        ...(linkToken ? { linkToken } : {}),
      },
      { status: 201 },
    )
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'conversation_start')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Start an ElevenLabs voice conversation',
  methods: {
    POST: {
      summary: 'Start a browser voice conversation for a binding (creates the AO run)',
      description:
        'Runs the binding\'s agent; the run waits in `waiting_external`. The invitee defaults to the caller (user or API key); `{ kind: "link" }` returns a single-use `linkToken` valid until the ring deadline.',
      requestBody: {
        contentType: 'application/json',
        schema: z.object({
          bindingKey: z.string().optional(),
          bindingId: z.string().uuid().optional(),
          channel: z.literal('browser').optional(),
          subject: z
            .object({ entityType: z.string().describe('Subject entity type, stored as given. Customer subjects use `customers:person` or `customers:company`; a `customers:person` subject links the call participant to the person (phone_calls, privacy).'), id: z.string().uuid(), fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() })
            .optional(),
          variables: z.record(z.string(), z.unknown()).optional(),
          invitee: z
            .union([
              z.object({ kind: z.literal('user'), userId: z.string().uuid().optional() }),
              z.object({ kind: z.literal('api_key'), apiKeyId: z.string().uuid() }),
              z.object({ kind: z.literal('link') }),
            ])
            .optional(),
        }),
      },
      responses: [
        {
          status: 201,
          description: 'Conversation requested',
          schema: z.object({
            ok: z.literal(true),
            id: z.string().uuid(),
            status: conversationStatusSchema,
            runId: z.string().uuid(),
            bindingId: z.string().uuid(),
            inviteeKind: z.enum(['user', 'api_key', 'link']),
            ringDeadline: z.string(),
            expiresAt: z.string(),
            linkToken: z.string().optional(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or input', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 429, description: 'Per-tenant concurrency limit reached (`concurrency_limit`)', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        ...elevenLabsErrors,
      ],
    },
  },
}
