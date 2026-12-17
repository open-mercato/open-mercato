import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { customerPurchaseApprovalPortalListQuerySchema } from '../../../data/validators'
import { loadApprovalIdPage, loadApprovalPageRows } from '../../../lib/approvalListing'
import {
  approvalErrorResponseSchema,
  approvalListResponseSchema,
  serializeApprovalView,
} from '../../../lib/approvalResponses'
import { buildPortalApprovalListWhere } from '../../../lib/portalApprovalAccess'
import { PORTAL_APPROVAL_VIEW_FEATURE, resolvePortalApprovalContext } from '../../../lib/portalApprovalAuth'
import { readDatabaseNow, toApprovalView } from '../../../services/customerPurchaseApprovalService'

const logger = createLogger('customer_groups')

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const contextOrResponse = await resolvePortalApprovalContext(req, PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    if (contextOrResponse instanceof Response) return contextOrResponse
    const context = contextOrResponse

    const url = new URL(req.url)
    const query = customerPurchaseApprovalPortalListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) {
      return NextResponse.json({ error: translate('customer_groups.errors.invalid_input', 'Invalid input') }, { status: 400 })
    }
    const { page, pageSize } = query.data

    const databaseNow = await readDatabaseNow(context.em)
    const where = buildPortalApprovalListWhere(context.principal)
    const idPage = await loadApprovalIdPage(context.em, where, databaseNow, page, pageSize)
    const rows = await loadApprovalPageRows(context.em, where, idPage.ids, {
      tenantId: context.principal.tenantId,
      organizationId: context.principal.organizationId,
    })
    return NextResponse.json({
      items: rows.map((row) => serializeApprovalView(toApprovalView(row, databaseNow))),
      total: idPage.total,
      page,
      pageSize,
      totalPages: Math.ceil(idPage.total / pageSize),
    })
  } catch (err) {
    logger.error('customer_groups.portal.approvals.list failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.portal_approvals_list_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalListFailed', 'Failed to load purchase approvals.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups Portal',
  summary: 'List the purchase approvals visible to the portal session',
  methods: {
    GET: {
      summary: 'List purchase approvals visible to the portal session',
      description:
        'Requires a customer session with customer_groups.portal.approvals.view. Holders of customer_groups.portal.approvals.decide see every request of their own company; everyone else sees only the requests they made. Live pending requests come first, then everything else, each newest first; a pending request past expiresAt is listed as expired. pageSize is at most 100. amountGross is a MoneyInput. Both decision notes, including the merchant note, are returned.',
      query: customerPurchaseApprovalPortalListQuerySchema,
      responses: [{ status: 200, description: 'A page of purchase approvals', schema: approvalListResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: approvalErrorResponseSchema },
        { status: 401, description: 'No customer session', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing the portal view feature, or no company association', schema: approvalErrorResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
