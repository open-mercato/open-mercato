import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { postInvoiceBodySchema } from '../../../../data/validators'
import { resolveScopedRouteContext, routeErrorResponse } from '../../../../lib/routeContext'
import { readJsonBody } from '../../../../lib/routeRequest'
import {
  POST_SALES_INVOICE_COMMAND_ID,
  POSTING_RESOURCE_KIND,
  type PostSalesInvoiceResult,
} from '../../../../commands/postSalesInvoiceToLedger'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.invoices.post'] },
}

const POSTING_ERRORS = {
  busy: {
    key: 'sales_invoices_gl_posting.errors.postingBusy',
    fallback: 'This invoice is being posted by another request. Try again.',
  },
  invalid: {
    key: 'sales_invoices_gl_posting.errors.invalidPostingRequest',
    fallback: 'The posting request is invalid.',
  },
  failureCode: 'sales_invoices_gl_posting.posting_route_failed',
}

const salesInvoiceIdSchema = z.uuid()

const postingResponseSchema = z.object({
  salesInvoiceId: z.uuid(),
  journalEntryId: z.uuid(),
  postedAt: z.string(),
  operationDate: z.string().describe('The calendar day (YYYY-MM-DD) the entry was posted on; also its document date'),
})

type RouteParams = { params: Promise<{ salesInvoiceId: string }> }

async function POST(req: Request, context: RouteParams) {
  try {
    const params = await context.params
    const salesInvoiceId = salesInvoiceIdSchema.parse(params.salesInvoiceId)
    const route = await resolveScopedRouteContext(req)
    const body = postInvoiceBodySchema.parse(await readJsonBody(req, route.translate))
    const guarded = await runRouteMutationGuards({
      container: route.container,
      req,
      auth: {
        userId: route.actorId,
        tenantId: route.scope.tenantId,
        organizationId: route.scope.organizationId,
        organizationScope: route.organizationScope,
      },
      input: {
        resourceKind: POSTING_RESOURCE_KIND,
        resourceId: salesInvoiceId,
        operation: 'update',
        mutationPayload: body,
      },
    })
    if (!guarded.ok) return guarded.response
    const finalBody = postInvoiceBodySchema.parse({ ...body, ...(guarded.modifiedPayload ?? {}) })

    const ctx: CommandRuntimeContext = {
      container: route.container,
      auth: route.auth,
      organizationScope: route.organizationScope,
      selectedOrganizationId: route.scope.organizationId,
      organizationIds: route.organizationScope?.filterIds ?? (route.auth.orgId ? [route.auth.orgId] : null),
      request: req,
    }
    const commandBus = route.container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<{ salesInvoiceId: string } & typeof finalBody, PostSalesInvoiceResult>(
      POST_SALES_INVOICE_COMMAND_ID,
      { input: { ...finalBody, salesInvoiceId }, ctx },
    )

    await guarded.runAfterSuccess()

    return NextResponse.json({
      salesInvoiceId: result.salesInvoiceId,
      journalEntryId: result.journalEntryId,
      postedAt: result.postedAt,
      operationDate: result.operationDate,
    })
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return routeErrorResponse(err, 'sales_invoices_gl_posting.postings.POST', POSTING_ERRORS)
  }
}

const postDoc: OpenApiMethodDoc = {
  summary: 'Post a sales invoice to the General Ledger',
  description:
    'Builds a balanced journal entry from the invoice lines and header totals, posts it through the ledger and records the posting. One posting per invoice. The optional operationDate (YYYY-MM-DD) sets the operation and document date of the entry; it is required when the invoice issue date is not exactly midnight UTC.',
  tags: ['Sales Invoice GL Posting'],
  requestBody: { schema: postInvoiceBodySchema },
  responses: [{ status: 200, description: 'The invoice was posted', schema: postingResponseSchema }],
  errors: [
    { status: 400, description: 'Invalid invoice id or request body (including an operationDate that is not a calendar date in YYYY-MM-DD format)' },
    { status: 403, description: 'Organization outside the caller scope' },
    { status: 404, description: 'Invoice not found in the selected organization (INVOICE_NOT_FOUND)' },
    { status: 409, description: 'The invoice is already posted (ALREADY_POSTED)' },
    {
      status: 422,
      description:
        'Posting refused before any write: POSTING_DISABLED, ACCOUNTS_NOT_CONFIGURED, ISSUE_DATE_MISSING, OPERATION_DATE_REQUIRED, INVOICE_TOTALS_MISMATCH, UNSUPPORTED_LINE_KIND, INVALID_LINE_ACCOUNTS, ACCOUNT_OUT_OF_SCOPE, CURRENCY_UNRESOLVED, BASE_CURRENCY_UNRESOLVED, EXCHANGE_RATE_MISSING, UNPOSTABLE_INVOICE_AMOUNTS, CONTRACTOR_OUT_OF_SCOPE, ORGANIZATION_REQUIRED, or a ledger rejection (for example a locked fiscal period) passed through without a code',
    },
    { status: 503, description: 'The invoice is being posted by another request, or the configs module that stores the posting settings is disabled (SETTINGS_STORAGE_UNAVAILABLE)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales Invoice GL Posting',
  summary: 'Sales invoice posting',
  methods: { POST: postDoc },
}

export { POST }
