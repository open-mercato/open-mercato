import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAiRequestAuth, getAiRequestContainer } from '../../../../request-scope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { AiPendingActionRepository } from '../../../../../data/repositories/AiPendingActionRepository'
import { hasRequiredFeatures } from '../../../../../lib/auth'
import { serializeExecutionResult, serializePendingActionForClient } from '../../../../../lib/pending-action-client'
import { AI_PENDING_ACTION_APPROVE_FEATURE } from '../../../../../lib/pending-action-types'
import { getAgent, loadAgentRegistry } from '../../../../../lib/agent-registry'
import { toolRegistry } from '../../../../../lib/tool-registry'
import { loadAllModuleTools } from '../../../../../lib/tool-loader'
import type { AiToolDefinition } from '../../../../../lib/types'
import {
  isRawToolPendingAction,
  runPendingActionConfirmationRechecks,
  type PendingActionRecheckResult,
} from '../../../../../lib/pending-action-recheck'
import {
  executeRecheckedPendingActionConfirm,
  type PendingActionExecuteContext,
} from '../../../../../lib/pending-action-executor'
import { AiAgentMutationPolicyOverrideRepository } from '../../../../../data/repositories/AiAgentMutationPolicyOverrideRepository'
import type { AiAgentMutationPolicy } from '../../../../../lib/ai-agent-definition'
import { isKnownMutationPolicy } from '../../../../../lib/agent-policy'
import { reportAiAssistantError } from '../../../../../lib/report-ai-assistant-error'

const logger = createLogger('ai_assistant')

/**
 * POST `/api/ai/actions/:id/confirm` — mutation approval gate confirm
 * endpoint (spec §9.4, Step 5.8).
 *
 * Invariant: every check from spec §9.4 is re-run on the server before the
 * tool handler executes. The original model-proposed tool arguments are
 * re-parsed through the CURRENT tool `inputSchema` so that a schema
 * migration between propose and confirm surfaces as `schema_drift`
 * (412) instead of silently passing through invalid data.
 *
 * Idempotency: calling this endpoint twice on the same pending-action id
 * returns the prior execution result without re-invoking the handler.
 */

const REQUIRED_FEATURE = 'ai_assistant.view'

const idParamSchema = z.object({
  id: z.string().trim().pipe(z.guid('id must be a UUID')),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Pending action (mutation approval gate) confirm',
  methods: {
    POST: {
      operationId: 'aiAssistantConfirmPendingAction',
      summary: 'Confirm an AI pending action, re-running every server-side check before execution.',
      description:
        'Re-verifies the full contract from spec §9.4 (status, expiry, agent registration, ' +
        'required features, mutation policy, tool whitelist, attachment tenant scope, record ' +
        'version, and schema drift; raw MCP / tools-api rows instead re-check tool exposure, ' +
        'approver and requester features, and API key validity), flips the pending-action state machine to `executing`, ' +
        'invokes the wrapped tool handler, and persists `executionResult`. Idempotent: a ' +
        'second call on a row already in `confirmed` state returns the prior result without ' +
        're-executing the handler.',
      responses: [
        {
          status: 200,
          description: 'Confirmation complete; body includes the serialized pending action and the mutation result.',
          mediaType: 'application/json',
        },
      ],
      errors: [
        { status: 400, description: 'The `:id` path parameter is not a UUID.' },
        { status: 401, description: 'Unauthenticated caller.' },
        { status: 403, description: 'Caller lacks `ai_assistant.view`, a required agent or tool feature, tool whitelist or exposure, the requester was revoked or lost features, or attachments are outside their tenant.' },
        { status: 404, description: 'Pending action or agent not found in the caller scope.' },
        { status: 409, description: 'Pending action is not in `pending` status or has expired.' },
        { status: 412, description: 'Record version changed between propose and confirm, or the input schema no longer accepts the stored payload.' },
        { status: 500, description: 'Unexpected server failure during confirm.' },
      ],
    },
  },
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [REQUIRED_FEATURE] },
}

interface RouteContext {
  params: Promise<{ id: string }>
}

async function executionInProgressResponse() {
  const { t } = await resolveTranslations()
  return jsonError(409, t('ai_assistant.errors.executionInProgress'), 'execution_still_active')
}

function jsonError(
  status: number,
  message: string,
  code: string,
  extra?: Record<string, unknown>,
): NextResponse {
  return NextResponse.json({ error: message, code, ...(extra ?? {}) }, { status })
}

function fromRecheckFailure(result: PendingActionRecheckResult & { ok: false }): NextResponse {
  return jsonError(result.status, result.message, result.code, result.extra)
}

export async function POST(req: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await getAiRequestAuth(req)
  if (!auth) {
    return jsonError(401, 'Unauthorized', 'unauthenticated')
  }
  if (auth.isApiKey) {
    return jsonError(
      403,
      'Pending actions are decided by a signed-in user, not an API key.',
      'api_key_cannot_decide',
    )
  }

  const rawParams = await context.params
  const paramResult = idParamSchema.safeParse(rawParams)
  if (!paramResult.success) {
    return jsonError(400, 'Invalid pending action id.', 'validation_error', {
      issues: paramResult.error.issues,
    })
  }
  const pendingActionId = paramResult.data.id

  try {
    const container = await getAiRequestContainer(req)
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
    })

    if (!hasRequiredFeatures([REQUIRED_FEATURE], acl.features, acl.isSuperAdmin, rbacService)) {
      return jsonError(403, `Caller lacks required feature "${REQUIRED_FEATURE}".`, 'forbidden')
    }

    if (!auth.tenantId) {
      return jsonError(
        404,
        `No pending action "${pendingActionId}" accessible to the caller.`,
        'pending_action_not_found',
      )
    }

    const em = container.resolve<EntityManager>('em')
    const repo = new AiPendingActionRepository(em)
    const row = await repo.getByIdForApprover(
      pendingActionId,
      { tenantId: auth.tenantId, organizationId: auth.orgId ?? null },
      {
        userId: auth.sub,
        canApproveAny: hasRequiredFeatures(
          [AI_PENDING_ACTION_APPROVE_FEATURE],
          acl.features,
          acl.isSuperAdmin,
        ),
      },
    )
    if (!row) {
      return jsonError(
        404,
        `No pending action "${pendingActionId}" accessible to the caller.`,
        'pending_action_not_found',
      )
    }

    // Idempotency short-circuit — a prior confirm already ran.
    if (row.status === 'executing' || (row.status === 'confirmed' && !row.executionResult)) {
      return executionInProgressResponse()
    }
    if (row.status === 'confirmed' || row.status === 'failed') {
      const executionResult = serializeExecutionResult(row.executionResult)
      return NextResponse.json({
        ok: row.status === 'confirmed',
        pendingAction: serializePendingActionForClient(row),
        mutationResult: executionResult,
      })
    }

    await loadAgentRegistry()
    await loadAllModuleTools()
    const isRawToolRow = isRawToolPendingAction(row)
    const agent = isRawToolRow ? null : getAgent(row.agentId)
    const tool = toolRegistry.getTool(row.toolName) as AiToolDefinition | undefined

    let mutationPolicyOverride: AiAgentMutationPolicy | null = null
    if (!isRawToolRow) {
      const policyOverrideRepo = new AiAgentMutationPolicyOverrideRepository(em)
      const overrideRow = await policyOverrideRepo.get(row.agentId, {
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
      })
      const rawOverridePolicy = overrideRow?.mutationPolicy ?? null
      mutationPolicyOverride =
        rawOverridePolicy && isKnownMutationPolicy(rawOverridePolicy) ? rawOverridePolicy : null
    }

    const recheckResult = await runPendingActionConfirmationRechecks({
      action: row,
      agent,
      tool,
      ctx: {
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
        userId: auth.sub,
        userFeatures: acl.features,
        isSuperAdmin: acl.isSuperAdmin,
        container,
        em,
      },
      mutationPolicyOverride,
    })
    if (!recheckResult.ok) {
      return fromRecheckFailure(recheckResult)
    }

    const executeCtx: PendingActionExecuteContext = {
      tenantId: auth.tenantId,
      organizationId: auth.orgId ?? null,
      userId: auth.sub,
      userFeatures: acl.features,
      isSuperAdmin: acl.isSuperAdmin,
      container,
    }

    const executed = await executeRecheckedPendingActionConfirm({
      action: row,
      agent: agent ?? null,
      tool: tool!,
      ctx: executeCtx,
      repo,
      failedRecords: recheckResult.failedRecords ?? null,
    }, recheckResult.executionPlan)

    if (!executed.ok && executed.executionResult.error?.code === 'execution_still_active') {
      return executionInProgressResponse()
    }
    return NextResponse.json({
      ok: executed.ok,
      pendingAction: serializePendingActionForClient(executed.action),
      mutationResult: serializeExecutionResult(executed.executionResult),
    })
  } catch (error) {
    logger.error('AI Pending Action CONFIRM — Failure', { err: error })
    reportAiAssistantError(error, 'ai_assistant.pending_action_confirm_failed')
    return jsonError(500, 'Failed to confirm pending action.', 'confirm_internal_error')
  }
}
