import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { customerPurchaseApprovalDecideRequestSchema } from '../../../../../data/validators'
import { approvalNotFoundError, mapApprovalServiceError } from '../../../../../lib/approvalErrors'
import {
  findStaffApproval,
  resolveStaffApprovalContext,
  staffDeciderUserId,
} from '../../../../../lib/approvalStaffContext'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
} from '../../../../../lib/authorizedOrgScope'
import {
  approvalErrorResponseSchema,
  approvalItemResponseSchema,
  approvalNotPendingResponseSchema,
  serializeApprovalView,
} from '../../../../../lib/approvalResponses'
import { CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID } from '../../../../../services/customerPurchaseApprovalService'

const logger = createLogger('customer_groups')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customer_groups.approvals.decide'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

// Decides the merchant slot. The actor is the authenticated staff user, never a body field;
// the service refuses a self-decision and any write that lost the compare-and-set (§6.6).
export async function POST(req: Request, routeContext: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const params = paramsSchema.safeParse(await routeContext.params)
    if (!params.success) throw approvalNotFoundError(translate)

    const context = await resolveStaffApprovalContext(req, translate, await createRequestContainer())
    const rawBody = await readJsonSafe<unknown>(req, {})
    assertExplicitBodyScopeMatches(rawBody, {
      tenantId: context.tenantId,
      organizationId: context.organizationScope?.selectedId ?? null,
      scope: context.organizationScope,
    })
    const current = await findStaffApproval(context, params.data.id)
    if (!current) throw approvalNotFoundError(translate)

    const parsedBody = customerPurchaseApprovalDecideRequestSchema.safeParse(rawBody)
    if (!parsedBody.success) {
      throw new CrudHttpError(400, { error: translate('customer_groups.errors.invalid_input', 'Invalid input') })
    }
    const deciderId = staffDeciderUserId(context.auth)
    if (!deciderId) {
      throw new CrudHttpError(403, {
        error: translate('customer_groups.errors.approvalDeciderRequired', 'Only a signed-in user can decide a purchase approval.'),
      })
    }

    await enforceCommandOptimisticLockWithGuards(context.container, {
      resourceKind: CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID,
      resourceId: current.id,
      current: current.updatedAt,
      request: req,
    })

    const guarded = await runRouteMutationGuards({
      container: context.container,
      req,
      auth: {
        userId: context.auth.sub,
        tenantId: context.tenantId,
        organizationId: current.organizationId,
        organizationScope: context.organizationScope,
      },
      input: {
        resourceKind: CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID,
        resourceId: current.id,
        operation: 'update',
        mutationPayload: parsedBody.data,
      },
    })
    if (!guarded.ok) return guarded.response
    const decision = guarded.modifiedPayload
      ? customerPurchaseApprovalDecideRequestSchema.parse(guarded.modifiedPayload)
      : parsedBody.data

    const view = await context.approvalService.decideApproval({
      scope: { tenantId: context.tenantId, organizationId: current.organizationId },
      approvalId: current.id,
      decision: decision.decision,
      actor: { actorType: 'staff_user', actorId: deciderId },
      note: decision.note,
      expectedUpdatedAt: readOptimisticLockExpected(req),
    })

    await guarded.runAfterSuccess()

    return NextResponse.json({ item: serializeApprovalView(view) })
  } catch (err) {
    const mapped = mapApprovalServiceError(err, translate)
    if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('customer_groups.approvals.decide failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.approvals_decide_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalDecideFailed', 'Failed to record the approval decision.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Decide a purchase approval (merchant slot)',
  methods: {
    POST: {
      summary: 'Record the merchant decision on a purchase approval',
      description:
        'Decides the merchant slot of a pending purchase approval with one compare-and-set update. The decider is the authenticated staff user. Send the optimistic-lock header with the updatedAt you read: a stale header answers the standard 409 conflict. Without a header the compare-and-set still refuses a request that is no longer pending (409 approval_not_pending, naming both slots and their deciders). The note is visible to the customer\'s portal users.',
      requestBody: { contentType: 'application/json', schema: customerPurchaseApprovalDecideRequestSchema },
      responses: [{ status: 200, description: 'The updated approval', schema: approvalItemResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid body', schema: approvalErrorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing customer_groups.approvals.decide, no deciding user, or self-decision', schema: approvalErrorResponseSchema },
        { status: 404, description: 'Purchase approval not found in the caller scope', schema: approvalErrorResponseSchema },
        { status: 409, description: 'Optimistic-lock conflict, or the request or its merchant slot is no longer pending', schema: approvalNotPendingResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
