import { reportAiAssistantError } from '../../../../../lib/report-ai-assistant-error'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAiRequestAuth, getAiRequestContainer } from '../../../../../lib/request-scope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { AiPendingActionRepository } from '../../../../../data/repositories/AiPendingActionRepository'
import { hasRequiredFeatures } from '../../../../../lib/auth'
import { serializePendingActionForClient } from '../../../../../lib/pending-action-client'
import {
  resolvePendingActionApiKeyCannotDecideMessage,
  resolvePendingActionInvalidIdMessage,
  resolvePendingActionInvalidJsonBodyMessage,
  resolvePendingActionInvalidReconcileBodyMessage,
  resolvePendingActionMissingFeatureMessage,
  resolvePendingActionNotFoundMessage,
  resolvePendingActionReconcileInternalErrorMessage,
  resolvePendingActionReconcileValidationMessages,
  resolvePendingActionUnauthenticatedMessage,
  type PendingActionReconcileValidationMessages,
} from '../../../../../lib/pending-action-messages'
import { executePendingActionReconcile } from '../../../../../lib/pending-action-reconcile'
import { AI_PENDING_ACTION_APPROVE_FEATURE } from '../../../../../lib/pending-action-types'

const logger = createLogger('ai_assistant')

/**
 * POST `/api/ai/actions/:id/reconcile` — operator-guided reconciliation for
 * stale `executing` pending actions (#5807).
 *
 * Security invariant (PR #12519): elapsed time never reverts an `executing`
 * action to `pending`/`cancelled`/`expired` or replays a mutation. Only a
 * signed-in approver who explicitly confirms they verified the target system's
 * audit records may record a terminal `confirmed` (`applied`) or `failed`
 * (`not_applied`) outcome once the configured staleness window has elapsed and
 * no live worker holds the execution lease.
 */

const REQUIRED_FEATURE = 'ai_assistant.view'

function buildIdParamSchema(messages: PendingActionReconcileValidationMessages) {
  return z.object({
    id: z.string().trim().pipe(z.guid(messages.idUuid)),
  })
}

function buildBodySchema(messages: PendingActionReconcileValidationMessages) {
  return z
    .object({
      outcome: z.enum(['applied', 'not_applied'], { error: messages.invalidOutcome }),
      auditVerified: z.literal(true, { error: messages.auditVerifiedRequired }),
      reason: z
        .string()
        .max(500, messages.reasonMax)
        .optional(),
      recordId: z
        .string()
        .trim()
        .min(1, messages.recordIdEmpty)
        .max(256, messages.recordIdMax)
        .optional(),
      commandName: z
        .string()
        .trim()
        .min(1, messages.commandNameEmpty)
        .max(256, messages.commandNameMax)
        .optional(),
    })
    .strict()
    .refine(
      (value) => value.outcome === 'applied' || (value.recordId === undefined && value.commandName === undefined),
      {
        message: messages.appliedOnlyFields,
        path: ['recordId'],
      },
    )
}

function localizeValidationIssues(
  issues: z.core.$ZodIssue[],
  messages: PendingActionReconcileValidationMessages,
): z.core.$ZodIssue[] {
  return issues.map((issue) =>
    issue.code === 'unrecognized_keys'
      ? { ...issue, message: messages.unrecognizedKeys }
      : issue,
  )
}

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Pending action (mutation approval gate) reconcile',
  methods: {
    POST: {
      operationId: 'aiAssistantReconcilePendingAction',
      summary: 'Reconcile a stale executing AI pending action after verifying target-system audit records.',
      description:
        'Allows a signed-in approver holding `ai_assistant.pending_actions.approve` to resolve ' +
        'a stale `executing` pending action after confirming target-system audit records (`auditVerified: true`) ' +
        'and confirming no live worker holds its execution lease. ' +
        'Outcome `applied` transitions `executing → confirmed` with reconciliation metadata (non-replayable); ' +
        'outcome `not_applied` transitions `executing → failed` with `error.code = "reconciled_not_applied"`, ' +
        'releasing the idempotency key for a fresh proposal without blind retry. ' +
        'Never reverts an action to `pending`, `cancelled`, or `expired`, and never invokes the tool handler.',
      responses: [
        {
          status: 200,
          description: 'Reconciliation recorded; body includes the serialized terminal pending action.',
          mediaType: 'application/json',
        },
      ],
      errors: [
        { status: 400, description: 'Invalid `:id` UUID, invalid JSON body, missing `auditVerified: true`, or invalid fields.' },
        { status: 401, description: 'Unauthenticated caller.' },
        { status: 403, description: 'API key caller or caller lacks `ai_assistant.view` / `ai_assistant.pending_actions.approve`.' },
        { status: 404, description: 'Pending action not found in the caller scope.' },
        { status: 409, description: 'Pending action is not in `executing` status, already has an execution result, has not exceeded the staleness window, or is still actively executing.' },
        { status: 500, description: 'Unexpected server failure during reconciliation.' },
      ],
    },
  },
}

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: [REQUIRED_FEATURE, AI_PENDING_ACTION_APPROVE_FEATURE],
  },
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

const BAD_JSON = Symbol.for('ai_assistant.reconcile.bad_json')

async function readRequestBody(req: NextRequest): Promise<unknown> {
  try {
    const text = await req.text()
    if (!text || text.trim().length === 0) return undefined
    return JSON.parse(text)
  } catch {
    return BAD_JSON
  }
}

export async function POST(req: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await getAiRequestAuth(req)
  if (!auth) {
    return jsonError(401, await resolvePendingActionUnauthenticatedMessage(), 'unauthenticated')
  }
  if (auth.isApiKey) {
    return jsonError(
      403,
      await resolvePendingActionApiKeyCannotDecideMessage(),
      'api_key_cannot_decide',
    )
  }

  const validationMessages = await resolvePendingActionReconcileValidationMessages()
  const rawParams = await context.params
  const paramResult = buildIdParamSchema(validationMessages).safeParse(rawParams)
  if (!paramResult.success) {
    return jsonError(400, await resolvePendingActionInvalidIdMessage(), 'validation_error', {
      issues: paramResult.error.issues,
    })
  }
  const pendingActionId = paramResult.data.id

  const rawBody = await readRequestBody(req)
  if (rawBody === BAD_JSON) {
    return jsonError(400, await resolvePendingActionInvalidJsonBodyMessage(), 'validation_error')
  }
  const bodyResult = buildBodySchema(validationMessages).safeParse(rawBody)
  if (!bodyResult.success) {
    return jsonError(400, await resolvePendingActionInvalidReconcileBodyMessage(), 'validation_error', {
      issues: localizeValidationIssues(bodyResult.error.issues, validationMessages),
    })
  }
  const parsedBody = bodyResult.data

  try {
    const container = await getAiRequestContainer(req)
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
    })

    if (!hasRequiredFeatures([REQUIRED_FEATURE], acl.features, acl.isSuperAdmin, rbacService)) {
      return jsonError(
        403,
        await resolvePendingActionMissingFeatureMessage(REQUIRED_FEATURE),
        'forbidden',
      )
    }

    if (!hasRequiredFeatures([AI_PENDING_ACTION_APPROVE_FEATURE], acl.features, acl.isSuperAdmin, rbacService)) {
      return jsonError(
        403,
        await resolvePendingActionMissingFeatureMessage(AI_PENDING_ACTION_APPROVE_FEATURE),
        'forbidden',
      )
    }

    if (!auth.tenantId) {
      return jsonError(
        404,
        await resolvePendingActionNotFoundMessage(),
        'pending_action_not_found',
      )
    }

    const em = container.resolve<EntityManager>('em')
    const repo = new AiPendingActionRepository(em)
    const row = await repo.getByIdForApprover(
      pendingActionId,
      { tenantId: auth.tenantId, organizationId: auth.orgId ?? null },
      { userId: auth.sub, canApproveAny: true },
    )
    if (!row) {
      return jsonError(
        404,
        await resolvePendingActionNotFoundMessage(),
        'pending_action_not_found',
      )
    }

    const result = await executePendingActionReconcile({
      action: row,
      ctx: {
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
        userId: auth.sub,
        container,
      },
      outcome: parsedBody.outcome,
      auditVerified: parsedBody.auditVerified,
      reason: parsedBody.reason,
      recordId: parsedBody.recordId,
      commandName: parsedBody.commandName,
      repo,
    })

    if (!result.ok) {
      return jsonError(result.status, result.message, result.code, result.extra)
    }

    return NextResponse.json({
      ok: true,
      pendingAction: serializePendingActionForClient(result.action),
    })
  } catch (error) {
    reportAiAssistantError(error, 'ai_assistant.ai_actions_reconcile_post_failed')
    logger.error('AI Pending Action RECONCILE — Failure', { err: error })
    reportTelemetryError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.pending_action_reconcile_route_failed',
    })
    return jsonError(
      500,
      await resolvePendingActionReconcileInternalErrorMessage(),
      'reconcile_internal_error',
    )
  }
}
