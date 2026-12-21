import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { approvalNotFoundError, mapApprovalServiceError } from '../../../../../lib/approvalErrors'
import {
  approvalErrorResponseSchema,
  approvalItemResponseSchema,
  approvalNotPendingResponseSchema,
  serializeApprovalView,
} from '../../../../../lib/approvalResponses'
import { isApprovalVisibleToPortalPrincipal } from '../../../../../lib/portalApprovalAccess'
import { PORTAL_APPROVAL_VIEW_FEATURE, resolvePortalApprovalContext } from '../../../../../lib/portalApprovalAuth'
import { CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID } from '../../../../../services/customerPurchaseApprovalService'

const logger = createLogger('customer_groups')

export const metadata = {
  POST: { requireAuth: false },
}

const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

// Withdraws the caller's own pending request. An invisible request answers 404; a visible
// request the caller did not make answers 403 from the service (requester only). There is no
// optimistic-lock header: the compare-and-set on `status = 'pending'` is the guard.
export async function POST(req: Request, routeContext: RouteContext) {
  const { translate } = await resolveTranslations()
  const notFound = () => {
    const error = approvalNotFoundError(translate)
    return NextResponse.json(error.body, { status: error.status })
  }
  try {
    const contextOrResponse = await resolvePortalApprovalContext(req, PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    if (contextOrResponse instanceof Response) return contextOrResponse
    const context = contextOrResponse

    const params = paramsSchema.safeParse(await routeContext.params)
    if (!params.success) return notFound()

    const scope = { tenantId: context.principal.tenantId, organizationId: context.principal.organizationId }
    const current = await context.approvalService.getApproval({ scope, approvalId: params.data.id })
    if (!current || !isApprovalVisibleToPortalPrincipal(context.principal, current)) return notFound()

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
        mutationPayload: {},
      },
    })
    if (!guarded.ok) return guarded.response

    const view = await context.approvalService.withdrawApproval({
      scope,
      approvalId: current.id,
      actor: {
        actorType: 'customer_user',
        actorId: context.auth.sub,
        customerEntityId: context.principal.customerEntityId,
      },
    })

    await guarded.runAfterSuccess()

    return NextResponse.json({ item: serializeApprovalView(view) })
  } catch (err) {
    const mapped = mapApprovalServiceError(err, translate)
    if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    logger.error('customer_groups.portal.approvals.withdraw failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.portal_approvals_withdraw_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalWithdrawFailed', 'Failed to withdraw the approval request.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups Portal',
  summary: 'Withdraw a purchase approval request',
  methods: {
    POST: {
      summary: 'Withdraw the caller\'s own pending purchase approval request',
      description:
        'Requires a customer session with customer_groups.portal.approvals.view. Only the requester can withdraw: a request the caller cannot see answers 404, a visible request the caller did not make answers 403 approval_withdraw_forbidden. No optimistic-lock header; a request that is no longer pending answers 409 approval_not_pending.',
      responses: [{ status: 200, description: 'The withdrawn approval', schema: approvalItemResponseSchema }],
      errors: [
        { status: 401, description: 'No customer session', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing the portal view feature, no company association, or not the requester', schema: approvalErrorResponseSchema },
        { status: 404, description: 'Not found, or not visible to the caller', schema: approvalErrorResponseSchema },
        { status: 409, description: 'The request is no longer pending', schema: approvalNotPendingResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
