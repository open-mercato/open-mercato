import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { AiPendingActionRepository } from '../../../../data/repositories/AiPendingActionRepository'
import { hasRequiredFeatures } from '../../../../lib/auth'
import { serializePendingActionWithRequester } from '../../../../lib/pending-action-client'
import { evaluateExecutingReconciliation } from '../../../../lib/pending-action-reconcile'
import { AI_PENDING_ACTION_APPROVE_FEATURE } from '../../../../lib/pending-action-types'
import { ensureModuleToolsLoaded } from '../../../../lib/tool-loader'
import { toolRegistry } from '../../../../lib/tool-registry'
import { reportAiAssistantError } from '../../../../lib/report-ai-assistant-error'

const logger = createLogger('ai_assistant')

/**
 * GET `/api/ai/actions/:id` — reconnect/polling endpoint for the Phase 3 WS-C
 * mutation approval gate (spec §9, Step 5.7).
 *
 * When the chat UI bounces (reload, tab switch, SSE reconnect) it carries a
 * `pendingActionId` from an earlier `mutation-preview-card` UI part and needs
 * to re-hydrate the pending row's current state. This route is the authoritative
 * read-side; the confirm/cancel routes (Steps 5.8 / 5.9) use the same
 * whitelist serializer so the UI always sees the same shape.
 */

const REQUIRED_FEATURE = 'ai_assistant.view'

const idParamSchema = z.object({
  id: z.string().trim().pipe(z.guid('id must be a UUID')),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Pending action (mutation approval gate) read-side',
  methods: {
    GET: {
      operationId: 'aiAssistantGetPendingAction',
      summary: 'Fetch the current state of an AI pending action by id.',
      description:
        'Returns the tenant-scoped {@link AiPendingAction} addressed by `:id`. Powers the ' +
        'chat UI reconnect/polling path: after a page reload or SSE reconnect the client ' +
        'carries the `pendingActionId` from an earlier `mutation-preview-card` UI part and ' +
        'calls this route to re-hydrate the card. Server-internal fields (`normalizedInput`, ' +
        '`createdByUserId`, `idempotencyKey`) are stripped by a whitelist serializer; the ' +
        'row\'s `channel` and `requester: { userId, apiKeyId }` are returned like on the list route. ' +
        'Enforces tenant/org scoping via the repository.',
      responses: [
        {
          status: 200,
          description:
            'Serialized pending action plus `channel` and `requester`. When a detailed preview is unavailable, `providedParameterNames` lists submitted schema fields without their values. Never includes normalizedInput, createdByUserId, or idempotencyKey.',
          mediaType: 'application/json',
        },
      ],
      errors: [
        { status: 400, description: 'The `:id` path parameter is not a UUID.' },
        { status: 401, description: 'Unauthenticated caller.' },
        { status: 403, description: 'Caller lacks the `ai_assistant.view` feature.' },
        { status: 404, description: 'No pending action with the given id is accessible to the caller.' },
        { status: 500, description: 'Internal runtime failure.' },
      ],
    },
  },
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [REQUIRED_FEATURE] },
}

interface RouteContext {
  params: Promise<{ id: string }>
}

function jsonError(
  status: number,
  message: string,
  code: string,
  extra?: Record<string, unknown>,
): NextResponse {
  return NextResponse.json({ error: message, code, ...(extra ?? {}) }, { status })
}

export async function GET(req: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return jsonError(401, 'Unauthorized', 'unauthenticated')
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
    const container = await createRequestContainer()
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
    const canApproveAny = hasRequiredFeatures(
      [AI_PENDING_ACTION_APPROVE_FEATURE],
      acl.features,
      acl.isSuperAdmin,
    )
    const row = await repo.getByIdForApprover(
      pendingActionId,
      { tenantId: auth.tenantId, organizationId: auth.orgId ?? null },
      {
        userId: auth.sub,
        canApproveAny,
      },
    )

    if (!row) {
      return jsonError(
        404,
        `No pending action "${pendingActionId}" accessible to the caller.`,
        'pending_action_not_found',
      )
    }

    const action = serializePendingActionWithRequester(row)
    if (row.status === 'executing') {
      const executionActive =
        typeof repo.isExecutionActive === 'function'
          ? await repo.isExecutionActive({ tenantId: auth.tenantId, pendingActionId: row.id })
          : false
      const reconciliation = evaluateExecutingReconciliation(row, {
        canReconcile: canApproveAny,
        executionActive,
      })
      if (reconciliation) action.reconciliation = reconciliation
    }
    if (!action.fieldDiff.length && !action.records?.length && !action.targetRecordId) {
      await ensureModuleToolsLoaded()
      const schema = toolRegistry.getTool(row.toolName)?.inputSchema
      action.providedParameterNames = schema instanceof z.ZodObject
        ? Object.keys(schema.shape).filter((key) => Object.hasOwn(row.normalizedInput ?? {}, key)).slice(0, 30)
        : []
    }

    return NextResponse.json(action)
  } catch (error) {
    logger.error('AI Pending Action GET — Failure', { err: error })
    reportAiAssistantError(error, 'ai_assistant.pending_action_load_failed')
    return jsonError(500, 'Failed to load pending action.', 'internal_error')
  }
}
