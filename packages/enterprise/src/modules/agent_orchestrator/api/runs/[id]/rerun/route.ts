import { NextResponse } from 'next/server'
import { ATTACHMENT_STORAGE_ERROR_DESCRIPTION, attachmentStorageErrorResponse, attachmentStorageErrorSchema } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { assertValidRequestOrganizationSelection } from '../../../../lib/requestOrganization'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { AgentRun } from '../../../../data/entities'
import { agentRerunRequestSchema, guardrailKind, guardrailPhase } from '../../../../data/validators'
import { type AgentRunCtx, type AgentRuntimeService } from '../../../../lib/runtime/agentRuntime'
import {
  AGENT_DEFINITION_STALE_CODE,
  AgentGuardrailBlockedError,
  isAgentNotFoundError,
  AgentOutputInvalidError,
  AgentRunTimeoutError,
  isAgentAttachmentError,
  isAgentCallSettingsUnsupportedError,
  isAgentDefinitionStaleError,
  isAgentInvokeDeniedError,
  isAgentPrincipalMissingError,
  isAgentRuntimeUnsupportedError,
  isRuntimeOverrideDisabledError,
} from '../../../../lib/runtime/errors'
import { isAgentCapacityError, resolveAdmissionMaxWaitMs } from '../../../../lib/runtime/admission'
import { withRerunOf } from '../../../../lib/runtime/rerunContext'
import { reconstructRunInputWithFiles } from '../../../../lib/runtime/fileInput'
import {
  agentAttachmentErrorResponse,
  agentAttachmentErrorSchema,
  agentDefinitionStaleErrorSchema,
  callSettingsUnsupportedErrorSchema,
  parseAgentRunRequest,
  runtimeOverrideDisabledErrorSchema,
  runtimeOverrideDisabledResponse,
  runtimeUnsupportedErrorSchema,
} from '../../../../lib/runtime/agentRunHttp'
import {
  invokerFromAuth,
  invokeDeniedBody,
  invokeDeniedErrorSchema,
  principalMissingBody,
  principalMissingErrorSchema,
} from '../../../../lib/access/invokeDenial'

/**
 * "Re-run" from the trace inspector: executes the run's agent again with the
 * SAME (decrypted) original input, through the exact playground execution path
 * (admission control, guardrails, disposition). The new run is linked back via
 * `rerun_of_run_id`, stamped at creation through the rerun async context.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.run'] },
}

const logger = createLogger('agent_orchestrator').child({ component: 'run-rerun-route' })

const errorSchema = z.object({ error: z.string() })
const resultSchema = z.object({ runId: z.string().uuid().nullable() })

/** 422 body for a guardrail `block` verdict — distinct from plain invalid output. */
const guardrailBlockedErrorSchema = errorSchema.extend({
  code: z.literal('guardrail_blocked'),
  kind: guardrailKind,
  phase: guardrailPhase,
  guardrailSetVersion: z.string().nullable(),
  ruleId: z.string().nullable().optional(),
})

type RouteContext = { params: Promise<{ id: string }>; auth?: AuthContext | null }

export async function POST(req: Request, ctx: RouteContext) {
  const auth = ctx.auth ?? null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId || !auth.sub) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  const rawBody = await readJsonSafe<unknown>(req, {})
  const body = agentRerunRequestSchema.safeParse(
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {},
  )
  if (!body.success) {
    return NextResponse.json(
      { error: 'Validation failed', fieldErrors: body.error.flatten().fieldErrors },
      { status: 422 },
    )
  }

  const container = await createRequestContainer()

  // Same fail-closed org attribution as the playground run route: the new run
  // must land in one concretely selected organization.
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  try {
    await assertValidRequestOrganizationSelection(scope, auth, req)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return crudHttpErrorResponse(err)
    }
    throw err
  }
  const organizationId = scope?.selectedId ?? null
  if (!organizationId) {
    return NextResponse.json(
      {
        error:
          'Select a single organization before re-running an agent. Agent runs must be attributed to one organization so the resulting proposal is reviewable in the caseload.',
      },
      { status: 400 },
    )
  }

  const em = (container.resolve('em') as EntityManager).fork()
  const sourceRun = await findOneWithDecryption(
    em,
    AgentRun,
    { id, tenantId: auth.tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId: auth.tenantId, organizationId },
  )
  if (!sourceRun) return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  if (sourceRun.source === 'draft') {
    return NextResponse.json(
      { error: 'Draft dry-runs cannot be rerun', code: 'agent_run_draft_cannot_rerun' },
      { status: 409 },
    )
  }

  const rerunInput = reconstructRunInputWithFiles(sourceRun.input, sourceRun.inputAttachments)

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: auth.tenantId, organizationId, userId: auth.sub },
    input: {
      resourceKind: 'agent_orchestrator.agent_run',
      resourceId: sourceRun.agentId,
      operation: 'create',
      mutationPayload: { input: rerunInput, ...body.data },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const guarded = parseAgentRunRequest(guardResult.modifiedPayload ?? { input: rerunInput, ...body.data })
  if (!guarded.ok) return guarded.response

  const runCtx: AgentRunCtx = {
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.sub,
    invoker: invokerFromAuth(auth),
    entryPoint: 'rerun',
    ...(guarded.callSettings ? { callSettings: guarded.callSettings } : {}),
  }

  const startedAt = new Date()
  try {
    const agentRuntime = container.resolve('agentRuntime') as AgentRuntimeService
    await withRerunOf(sourceRun.id, () => agentRuntime.run(sourceRun.agentId, guarded.input, runCtx))
  } catch (err) {
    const storageResponse = await attachmentStorageErrorResponse(err)
    if (storageResponse) return storageResponse
    if (isAgentAttachmentError(err)) {
      return agentAttachmentErrorResponse(err)
    }
    if (isAgentNotFoundError(err)) {
      return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
    }
    if (isAgentInvokeDeniedError(err)) {
      return NextResponse.json(invokeDeniedBody(err, sourceRun.agentId), { status: 403 })
    }
    if (isAgentPrincipalMissingError(err)) {
      return NextResponse.json(principalMissingBody(err, sourceRun.agentId), { status: 409 })
    }
    if (isAgentCallSettingsUnsupportedError(err)) {
      return NextResponse.json(
        { error: 'This agent does not accept per-call model settings', code: 'agent_call_settings_unsupported' },
        { status: 422 },
      )
    }
    if (isAgentRuntimeUnsupportedError(err)) {
      return NextResponse.json(
        { error: 'This agent cannot run on the native runtime', code: 'agent_runtime_unsupported' },
        { status: 422 },
      )
    }
    if (isRuntimeOverrideDisabledError(err)) return runtimeOverrideDisabledResponse()
    // Subclass FIRST: a guardrail block is a policy verdict, not a model bug —
    // the typed reason (kind/phase/set version) must reach the client instead
    // of the generic invalid-output message (data-honesty spec §3.6).
    if (err instanceof AgentGuardrailBlockedError) {
      return NextResponse.json(
        {
          error: 'Blocked by a runtime guardrail',
          code: 'guardrail_blocked',
          kind: err.kind,
          phase: err.phase,
          guardrailSetVersion: err.guardrailSetVersion ?? null,
          ruleId: err.ruleId ?? null,
        },
        { status: 422 },
      )
    }
    if (err instanceof AgentOutputInvalidError) {
      return NextResponse.json({ error: 'Agent produced invalid output' }, { status: 422 })
    }
    if (err instanceof AgentRunTimeoutError) {
      return NextResponse.json({ error: 'The agent run timed out before producing a result' }, { status: 422 })
    }
    if (isAgentCapacityError(err)) {
      const retryAfterSeconds = Math.max(1, Math.ceil(resolveAdmissionMaxWaitMs() / 1000))
      return NextResponse.json(
        { error: 'Agent run capacity is exhausted — retry shortly' },
        { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
      )
    }
    if (isAgentDefinitionStaleError(err)) {
      return NextResponse.json(
        {
          error: 'Agent definition references a removed or incompatible tool or skill',
          code: AGENT_DEFINITION_STALE_CODE,
          ...(err.reason ? { reason: err.reason.slice(0, 300) } : {}),
        },
        { status: 503 },
      )
    }
    throw err
  }

  await guardResult.runAfterSuccess()

  const newRun = await findOneWithDecryption(
    em.fork(),
    AgentRun,
    {
      rerunOfRunId: sourceRun.id,
      tenantId: auth.tenantId,
      organizationId,
      createdAt: { $gte: startedAt },
    },
    { orderBy: { createdAt: 'desc' } },
    { tenantId: auth.tenantId, organizationId },
  )

  if (
    newRun &&
    Array.isArray(sourceRun.inputAttachments) &&
    sourceRun.inputAttachments.length > 0 &&
    Array.isArray(newRun.inputAttachments) &&
    newRun.inputAttachments.length > 0
  ) {
    const sourceDigests = new Map(sourceRun.inputAttachments.map((item) => [item.attachmentId, item.sha256]))
    const driftedIds = newRun.inputAttachments
      .filter((item) => {
        const previous = sourceDigests.get(item.attachmentId)
        return previous !== undefined && previous !== item.sha256
      })
      .map((item) => item.attachmentId)
    if (driftedIds.length > 0) {
      logger.warn('Rerun attachment SHA-256 drift detected', {
        sourceRunId: sourceRun.id,
        newRunId: newRun.id,
        driftedAttachmentIds: driftedIds,
      })
    }
  }

  return NextResponse.json({ runId: newRun?.id ?? null })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Re-run an agent run',
  methods: {
    POST: {
      summary: 'Execute the run again with its original input',
      description:
        'Runs the same agent with the decrypted original input through the standard execution path (admission control, guardrails, disposition) and links the new run via rerun_of_run_id. Returns the new run id. Org-scoped; gated by agent_orchestrator.agents.run. The body is optional: `callSettings` (same keys and limits as POST /agents/{id}/run) override the agent\'s model settings for the new run only; without them the new run uses the agent\'s current settings.',
      requestBody: {
        contentType: 'application/json',
        schema: agentRerunRequestSchema,
        description: 'Optional per-call model settings for the new run.',
      },
      responses: [{ status: 200, description: 'The new run id', schema: resultSchema }],
      errors: [
        {
          status: 400,
          description:
            'Tenant context missing, no single organization is selected, or `callSettings` sent to an agent declaring `allowRuntimeOverride: false` (`code: "runtime_override_disabled"`)',
          schema: z.union([errorSchema, runtimeOverrideDisabledErrorSchema]),
        },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        {
          status: 403,
          description:
            'Missing agent_orchestrator.agents.run, the caller may not invoke the run\'s agent (`code: "agent_invoke_denied"`), or attachment access is denied (`code: "agent_attachment_access_denied"`)',
          schema: z.union([errorSchema, invokeDeniedErrorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 404,
          description:
            'Unknown run id, cross-tenant run, the agent is no longer registered, or a referenced attachment is not found/not accessible (`code: "agent_attachment_not_found"`)',
          schema: z.union([errorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 409,
          description:
            'The run\'s agent declares `principal.required` and has no enabled principal in this organization (`code: "agent_principal_missing"`), or the run is a draft dry-run (`code: "agent_run_draft_cannot_rerun"`)',
          schema: z.union([principalMissingErrorSchema, errorSchema]),
        },
        {
          status: 422,
          description:
            'Invalid `callSettings`, invalid model output, run wall-clock timeout, `callSettings` the agent\'s runtime cannot apply (`code: "agent_call_settings_unsupported"`), an unsupported runtime contract (`code: "agent_runtime_unsupported"`), an attachment validation/limit/model-support error (`code: "agent_attachment_*"`), or a runtime guardrail block (`code: "guardrail_blocked"`)',
          schema: z.union([
            errorSchema,
            guardrailBlockedErrorSchema,
            callSettingsUnsupportedErrorSchema,
            runtimeUnsupportedErrorSchema,
            agentAttachmentErrorSchema,
          ]),
        },
        { status: 429, description: 'Agent run capacity exhausted (admission control); includes Retry-After', schema: errorSchema },
        {
          status: 503,
          description: `${ATTACHMENT_STORAGE_ERROR_DESCRIPTION}, a UI-defined agent references a removed/forbidden tool or skill (\`code: "agent_definition_stale_reference"\`), or attachment service/bounded-stream unavailable (\`code: "agent_attachment_service_unavailable" | "agent_attachment_bounded_read_unsupported"\`)`,
          schema: z.union([attachmentStorageErrorSchema, agentDefinitionStaleErrorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 504,
          description: 'Attachment access evaluation timed out (`code: "agent_attachment_access_timeout"`)',
          schema: agentAttachmentErrorSchema,
        },
      ],
    },
  },
}
