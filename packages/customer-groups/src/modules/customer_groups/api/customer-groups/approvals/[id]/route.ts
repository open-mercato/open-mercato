import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { approvalNotFoundError } from '../../../../lib/approvalErrors'
import { findStaffApproval, resolveStaffApprovalContext } from '../../../../lib/approvalStaffContext'
import { buildCrudErrorResponse } from '../../../../lib/authorizedOrgScope'
import {
  approvalErrorResponseSchema,
  approvalItemResponseSchema,
  serializeApprovalView,
} from '../../../../lib/approvalResponses'
import { readDatabaseNow, toApprovalView } from '../../../../services/customerPurchaseApprovalService'

const logger = createLogger('customer_groups')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.approvals.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

export async function GET(req: Request, routeContext: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const params = paramsSchema.safeParse(await routeContext.params)
    if (!params.success) throw approvalNotFoundError(translate)

    const context = await resolveStaffApprovalContext(req, translate, await createRequestContainer())
    const approval = await findStaffApproval(context, params.data.id)
    if (!approval) throw approvalNotFoundError(translate)

    const databaseNow = await readDatabaseNow(context.em)
    return NextResponse.json({ item: serializeApprovalView(toApprovalView(approval, databaseNow)) })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('customer_groups.approvals.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.approvals_get_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalLoadFailed', 'Failed to load the purchase approval.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Get a purchase approval',
  methods: {
    GET: {
      summary: 'Get one purchase approval by id',
      description:
        'One purchase approval in the caller\'s organization scope. An unknown id or an approval of another organization answers 404 with the same body. amountGross is a MoneyInput; a pending request past expiresAt reads as expired.',
      responses: [{ status: 200, description: 'The purchase approval', schema: approvalItemResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing customer_groups.approvals.view', schema: approvalErrorResponseSchema },
        { status: 404, description: 'Purchase approval not found in the caller scope', schema: approvalErrorResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
