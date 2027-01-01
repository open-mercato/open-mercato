import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { splitIdListParam } from '@open-mercato/shared/lib/crud/ids'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { customerPurchaseApprovalListQuerySchema } from '../../../data/validators'
import { resolveStaffApprovalContext, staffApprovalScopeWhere } from '../../../lib/approvalStaffContext'
import { buildCrudErrorResponse } from '../../../lib/authorizedOrgScope'
import { andWhere, approvalStatusWhere, loadApprovalIdPage, loadApprovalPageRows } from '../../../lib/approvalListing'
import {
  approvalErrorResponseSchema,
  approvalListResponseSchema,
  serializeApprovalView,
} from '../../../lib/approvalResponses'
import { readDatabaseNow, toApprovalView } from '../../../services/customerPurchaseApprovalService'

const logger = createLogger('customer_groups')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.approvals.view'] },
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const url = new URL(req.url)
    const query = customerPurchaseApprovalListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) {
      throw new CrudHttpError(400, { error: translate('customer_groups.errors.invalid_input', 'Invalid input') })
    }
    const { page, pageSize, status, customerId, subjectType } = query.data

    const context = await resolveStaffApprovalContext(req, translate, await createRequestContainer())
    const scopeWhere = staffApprovalScopeWhere(context)
    if (!scopeWhere) return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 0 })

    const databaseNow = await readDatabaseNow(context.em)
    const filters: Record<string, unknown> = { ...scopeWhere }
    if (customerId) filters.customerId = customerId
    if (subjectType) filters.subjectType = subjectType
    const ids = splitIdListParam(query.data.ids)
    if (ids.length) filters.id = { $in: ids }
    const where = status ? andWhere(filters, approvalStatusWhere(status, databaseNow)) : filters

    const idPage = await loadApprovalIdPage(context.em, where, databaseNow, page, pageSize)
    const rows = await loadApprovalPageRows(context.em, where, idPage.ids, { tenantId: context.tenantId })
    return NextResponse.json({
      items: rows.map((row) => serializeApprovalView(toApprovalView(row, databaseNow))),
      total: idPage.total,
      page,
      pageSize,
      totalPages: Math.ceil(idPage.total / pageSize),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('customer_groups.approvals.list failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.approvals_list_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.approvalListFailed', 'Failed to load purchase approvals.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'List purchase approvals',
  methods: {
    GET: {
      summary: 'List purchase approvals',
      description:
        'Purchase approval requests in the caller\'s tenant and organization scope, filterable by status, customerId, subjectType and ids (at most 100 uuids). Live pending requests come first, then everything else, each newest first. A pending request past expiresAt is listed, filtered and ranked as expired. amountGross is a MoneyInput.',
      query: customerPurchaseApprovalListQuerySchema,
      responses: [{ status: 200, description: 'A page of purchase approvals', schema: approvalListResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query or tenant context missing', schema: approvalErrorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: approvalErrorResponseSchema },
        { status: 403, description: 'Missing customer_groups.approvals.view', schema: approvalErrorResponseSchema },
        { status: 500, description: 'Unexpected failure', schema: approvalErrorResponseSchema },
      ],
    },
  },
}
