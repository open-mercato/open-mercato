import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { approvalNotFoundError } from '../../../../lib/approvalErrors'
import {
  approvalErrorResponseSchema,
  approvalItemResponseSchema,
  serializeApprovalView,
} from '../../../../lib/approvalResponses'
import { isApprovalVisibleToPortalPrincipal } from '../../../../lib/portalApprovalAccess'
import { PORTAL_APPROVAL_VIEW_FEATURE, resolvePortalApprovalContext } from '../../../../lib/portalApprovalAuth'

const logger = createLogger('customer_groups')

export const metadata = {
  GET: { requireAuth: false },
}

const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

export async function GET(req: Request, routeContext: RouteContext) {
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
    const approval = await context.approvalService.getApproval({ scope, approvalId: params.data.id })
    if (!approval || !isApprovalVisibleToPortalPrincipal(context.principal, approval)) return notFound()

    return NextResponse.json({ item: serializeApprovalView(approval) })
  } catch (err) {
    logger.error('customer_groups.portal.approvals.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.portal_approvals_get_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalLoadFailed', 'Failed to load the purchase approval.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups Portal',
  summary: 'Get a purchase approval visible to the portal session',
  methods: {
    GET: {
      summary: 'Get one purchase approval visible to the portal session',
      description:
        'Requires a customer session with customer_groups.portal.approvals.view and the list\'s visibility rule. An unknown id, another company\'s approval, or (without the decide feature) another user\'s request answers 404 with the same body. Both decision notes, including the merchant note, are returned.',
      responses: [{ status: 200, description: 'The purchase approval', schema: approvalItemResponseSchema }],
      errors: [
        { status: 401, description: 'No customer session', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing the portal view feature, or no company association', schema: approvalErrorResponseSchema },
        { status: 404, description: 'Not found, or not visible to the caller', schema: approvalErrorResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
