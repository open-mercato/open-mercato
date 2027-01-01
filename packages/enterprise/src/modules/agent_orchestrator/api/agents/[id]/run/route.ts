import { NextResponse } from 'next/server'
import { attachmentStorageErrorResponse, attachmentStorageErrorSchema } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { assertValidRequestOrganizationSelection } from '../../../../lib/requestOrganization'
import { agentRunRequestSchema } from '../../../../data/validators'
import type { AgentRunCtx, AgentRuntimeService } from '../../../../lib/runtime/agentRuntime'
import { callerHasAuthorFeature } from '../../../../lib/authoring/agentDefinitionValidation'
import { invokerFromAuth, invokeDeniedErrorSchema, principalMissingErrorSchema } from '../../../../lib/access/invokeDenial'
import {
  agentAttachmentErrorSchema,
  agentDefinitionStaleErrorSchema,
  agentRunErrorResponse,
  agentRunErrorSchema as errorSchema,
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
} from '../../../../lib/runtime/agentRunHttp'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.run'] },
}

type RouteContext = { params: Promise<{ id: string }>; auth?: AuthContext | null }

export async function POST(req: Request, ctx: RouteContext) {
  const auth = ctx.auth ?? null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId || !auth.sub) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }

  const { id } = await ctx.params
  const body = await readJsonSafe(req, {})
  const parsed = parseAgentRunRequest(body)
  if (!parsed.ok) return parsed.response

  const container = await createRequestContainer()

  // Attribute the run to the concretely selected organization, resolved through
  // the canonical scope resolver (the same one the caseload reads with). Raw
  // `auth.orgId` is not trustworthy here: under the "All organizations" scope it
  // is either null (superadmin) or a stale account/home org, which would stamp an
  // AgentRun/AgentProposal under an org the caseload never queries — silently
  // orphaning the proposal from human disposition (#3629). Fail closed instead.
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
          'Select a single organization before running an agent. Agent runs must be attributed to one organization so the resulting proposal is reviewable in the caseload.',
      },
      { status: 400 },
    )
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: auth.tenantId, organizationId, userId: auth.sub },
    input: {
      resourceKind: 'agent_orchestrator.agent_run',
      resourceId: id,
      operation: 'create',
      mutationPayload: {
        input: parsed.input,
        ...(parsed.callSettings ? { callSettings: parsed.callSettings } : {}),
        ...(parsed.lifecycle ? { lifecycle: parsed.lifecycle } : {}),
        ...(parsed.clientRunId ? { clientRunId: parsed.clientRunId } : {}),
      },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const guarded = guardResult.modifiedPayload ? parseAgentRunRequest(guardResult.modifiedPayload) : parsed
  if (!guarded.ok) return guarded.response

  if (guarded.lifecycle === 'draft') {
    const canAuthor = await callerHasAuthorFeature({
      container,
      auth,
      tenantId: auth.tenantId,
      organizationId,
    })
    if (!canAuthor) {
      return NextResponse.json(
        {
          error: 'Missing agent_orchestrator.agents.author permission to run draft agent definitions',
          code: 'agent_definition_draft_not_allowed',
        },
        { status: 403 },
      )
    }
  }

  const runIdObserver = createRunIdObserver()
  const runCtx: AgentRunCtx = {
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.sub,
    invoker: invokerFromAuth(auth),
    entryPoint: 'run_api',
    onRunPersisted: runIdObserver.onRunPersisted,
    abortSignal: req.signal,
    ...(guarded.callSettings ? { callSettings: guarded.callSettings } : {}),
    ...(guarded.lifecycle ? { lifecycle: guarded.lifecycle } : {}),
    ...(guarded.clientRunId ? { progressClientRunId: guarded.clientRunId } : {}),
  }

  let result: unknown
  try {
    const agentRuntime = container.resolve('agentRuntime') as AgentRuntimeService
    result = await agentRuntime.run(id, guarded.input, runCtx)
  } catch (err) {
    const storageResponse = await attachmentStorageErrorResponse(err)
    if (storageResponse) return storageResponse
    return agentRunErrorResponse(err, id, runIdObserver.runId())
  }

  await guardResult.runAfterSuccess()

  return agentRunSuccessResponse(container, result, runIdObserver.runId(), {
    tenantId: auth.tenantId,
    organizationId,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Run an agent (Playground — engineering primitive)',
  methods: {
    POST: {
      summary: 'Run one agent directly (Playground, evals, diagnostics)',
      description:
        'An ENGINEERING primitive, not a business-orchestration one. It runs a single agent synchronously and returns what it produced; it has no retry, no wait states, no signals, no cancellation and no durable business lifecycle, because an AgentRun records an agent execution rather than a business process. Use it for the Playground, development, evals, diagnostics and sub-agent invocation. To start durable business work — from an integration, a schedule, an event or by hand — call POST /processes/{id}/executions and observe agent_orchestrator.process.execution.* instead; a caller coupled to an agent id cannot be refactored around. Runs the agent in object mode under the caller scope, persists an AgentRun (and an AgentProposal for proposal results), and returns the typed AgentResult plus additive sibling fields: `runId` (the persisted AgentRun id) `proposalId` (the newest AgentProposal created by the run, null for researcher runs) and `integrity` (the output-integrity summary derived from the run\'s guardrail check rows — `outcome` plus one `{ ruleId, kind, result, dropped, repaired }` entry per integrity rule — null for agents without integrity rules).',
      requestBody: {
        contentType: 'application/json',
        schema: agentRunRequestSchema,
        description:
          'Agent input payload (shape is agent-specific) plus optional `callSettings` (temperature 0–2, topP 0–1, topK 1–1000, maxOutputTokens 1–32768, seed, at most 4 stopSequences of up to 64 characters, penalties -2–2), merged over the agent\'s `modelSettings`. An optional `clientRunId` (UUID) asks a native run to emit `agent_orchestrator.run.progress` events, delivered only to the calling user and echoing the id. Unknown keys, `providerOptions` and out-of-range values are rejected with 422.',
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
          description:
            'Tenant context missing, no single organization is selected (run under "All organizations" is rejected), or `callSettings` sent to an agent declaring `allowRuntimeOverride: false` (`code: "runtime_override_disabled"`)',
          schema: z.union([errorSchema, runtimeOverrideDisabledErrorSchema]),
        },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        {
          status: 403,
          description:
            'Missing agent_orchestrator.agents.run, the caller may not invoke this agent (`code: "agent_invoke_denied"`), or attachment access is denied (`code: "agent_attachment_access_denied"`)',
          schema: z.union([errorSchema, invokeDeniedErrorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 404,
          description: 'Unknown agent id or attachment not found (`code: "agent_attachment_not_found"`)',
          schema: z.union([errorSchema, agentAttachmentErrorSchema]),
        },
        {
          status: 409,
          description:
            'The agent declares `principal.required` and has no enabled principal in this organization (`code: "agent_principal_missing"`)',
          schema: principalMissingErrorSchema,
        },
        {
          status: 422,
          description:
            'Invalid input or `callSettings`, invalid model output, run wall-clock timeout, `callSettings` sent to an agent whose runtime cannot apply them (`code: "agent_call_settings_unsupported"`), an unsupported runtime contract (`code: "agent_runtime_unsupported"`), a native attachment validation/capability failure (`code: "agent_attachment_*"`), or a runtime guardrail block (`code: "guardrail_blocked"`)',
          schema: z.union([errorSchema, guardrailBlockedErrorSchema, callSettingsUnsupportedErrorSchema, runtimeUnsupportedErrorSchema, agentAttachmentErrorSchema]),
        },
        { status: 429, description: 'Agent run capacity exhausted (admission control); includes Retry-After', schema: errorSchema },
        {
          status: 500,
          description:
            'The run failed for a reason this route does not classify (`code: "agent_run_failed"`), or the LLM provider rejected the agent output schema (`code: "outcome_schema_rejected"`); `reason` is present on the latter, and on the former only when the LLM provider wrote the message',
          schema: z.union([unclassifiedErrorSchema, outcomeSchemaRejectedErrorSchema]),
        },
        {
          status: 503,
          description:
            'The deployment has no usable LLM provider, the provider no longer serves the configured model (`code: "provider_model_unavailable"`), a UI-defined agent references a removed/forbidden tool or skill (`code: "agent_definition_stale_reference"`), attachment storage configuration is rejected (`ATTACHMENT_STORAGE_CONFIGURATION_INVALID`), or attachment bounded streaming / service is unavailable',
          schema: z.union([
            modelUnavailableErrorSchema,
            providerModelUnavailableErrorSchema,
            agentDefinitionStaleErrorSchema,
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
