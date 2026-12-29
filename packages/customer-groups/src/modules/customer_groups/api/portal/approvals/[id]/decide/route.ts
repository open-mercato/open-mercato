import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { customerPurchaseApprovalDecideRequestSchema } from '../../../../../data/validators'
import { approvalNotFoundError, mapApprovalServiceError } from '../../../../../lib/approvalErrors'
import { PORTAL_APPROVAL_DECIDE_FEATURE } from '../../../../../lib/approvalPortalAudience'
import {
  approvalErrorResponseSchema,
  approvalItemResponseSchema,
  approvalNotPendingResponseSchema,
  serializeApprovalView,
} from '../../../../../lib/approvalResponses'
import { isApprovalVisibleToPortalPrincipal } from '../../../../../lib/portalApprovalAccess'
import { resolvePortalApprovalContext } from '../../../../../lib/portalApprovalAuth'
import { CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID } from '../../../../../services/customerPurchaseApprovalService'

const logger = createLogger('customer_groups')

export const metadata = {
  POST: { requireAuth: false },
}

const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

// Decides the buyer slot. Visibility is checked before any write, so an invisible approval
// answers the unknown-id 404. The mutation guards get `userFeatures: []`: a customer user is
// unknown to the staff RBAC service, as in the other portal write routes.
export async function POST(req: Request, routeContext: RouteContext) {
  const { translate } = await resolveTranslations()
  const notFound = () => {
    const error = approvalNotFoundError(translate)
    return NextResponse.json(error.body, { status: error.status })
  }
  try {
    const contextOrResponse = await resolvePortalApprovalContext(req, PORTAL_APPROVAL_DECIDE_FEATURE, translate, await createRequestContainer())
    if (contextOrResponse instanceof Response) return contextOrResponse
    const context = contextOrResponse

    const params = paramsSchema.safeParse(await routeContext.params)
    if (!params.success) return notFound()

    const scope = { tenantId: context.principal.tenantId, organizationId: context.principal.organizationId }
    const current = await context.approvalService.getApproval({ scope, approvalId: params.data.id })
    if (!current || !isApprovalVisibleToPortalPrincipal(context.principal, current)) return notFound()

    const parsedBody = customerPurchaseApprovalDecideRequestSchema.safeParse(await readJsonSafe<unknown>(req, {}))
    if (!parsedBody.success) {
      return NextResponse.json({ error: translate('customer_groups.errors.invalid_input', 'Invalid input') }, { status: 400 })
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
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userFeatures: [],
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
      scope,
      approvalId: current.id,
      decision: decision.decision,
      actor: {
        actorType: 'customer_user',
        actorId: context.auth.sub,
        customerEntityId: context.principal.customerEntityId,
      },
      note: decision.note,
      expectedUpdatedAt: readOptimisticLockExpected(req),
    })

    await guarded.runAfterSuccess()

    return NextResponse.json({ item: serializeApprovalView(view) })
  } catch (err) {
    const mapped = mapApprovalServiceError(err, translate)
    if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    logger.error('customer_groups.portal.approvals.decide failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.portal_approvals_decide_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalDecideFailed', 'Failed to record the approval decision.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups Portal',
  summary: 'Decide a purchase approval (buyer slot)',
  methods: {
    POST: {
      summary: 'Record the buyer decision on a purchase approval',
      description:
        'Requires a customer session with customer_groups.portal.approvals.decide. Decides the buyer slot of a pending purchase approval of the caller\'s company with one compare-and-set update; the decider is the session\'s customer user. Send the optimistic-lock header with the updatedAt you read: a stale header answers the standard 409 conflict. Without a header the compare-and-set still refuses a request that is no longer pending (409 approval_not_pending). Another company\'s approval answers 404.',
      requestBody: { contentType: 'application/json', schema: customerPurchaseApprovalDecideRequestSchema },
      responses: [{ status: 200, description: 'The updated approval', schema: approvalItemResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid body', schema: approvalErrorResponseSchema },
        { status: 401, description: 'No customer session', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing the portal decide feature, no company association, or self-decision', schema: approvalErrorResponseSchema },
        { status: 404, description: 'Not found, or not visible to the caller', schema: approvalErrorResponseSchema },
        { status: 409, description: 'Optimistic-lock conflict, or the request or its buyer slot is no longer pending', schema: approvalNotPendingResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
