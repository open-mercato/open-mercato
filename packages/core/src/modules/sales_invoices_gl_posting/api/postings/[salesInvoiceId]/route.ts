import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { SalesInvoiceGlPosting } from '../../../data/entities'
import { resolveScopedRouteContext, routeErrorResponse } from '../../../lib/routeContext'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.invoices.post'] },
}

const READ_ERRORS = {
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

const postingRecordSchema = z.object({
  salesInvoiceId: z.uuid(),
  journalEntryId: z.uuid(),
  contractorId: z.uuid().nullable(),
  postedAt: z.string(),
})

type RouteParams = { params: Promise<{ salesInvoiceId: string }> }

async function GET(req: Request, context: RouteParams) {
  try {
    const params = await context.params
    const salesInvoiceId = salesInvoiceIdSchema.parse(params.salesInvoiceId)
    const route = await resolveScopedRouteContext(req)
    const em = route.container.resolve('em') as EntityManager
    const posting = await findOneWithDecryption(
      em,
      SalesInvoiceGlPosting,
      { salesInvoiceId, tenantId: route.scope.tenantId, organizationId: route.scope.organizationId },
      undefined,
      route.scope,
    )
    if (!posting) {
      throw new CrudHttpError(404, {
        error: route.translate('sales_invoices_gl_posting.errors.postingNotFound', 'This sales invoice has not been posted.'),
        code: 'POSTING_NOT_FOUND',
      })
    }
    return NextResponse.json({
      salesInvoiceId: posting.salesInvoiceId,
      journalEntryId: posting.journalEntryId,
      contractorId: posting.contractorId ?? null,
      postedAt: posting.postedAt.toISOString(),
    })
  } catch (err) {
    return routeErrorResponse(err, 'sales_invoices_gl_posting.postings.GET', READ_ERRORS)
  }
}

const getDoc: OpenApiMethodDoc = {
  summary: 'Read the posting record of a sales invoice',
  tags: ['Sales Invoice GL Posting'],
  responses: [{ status: 200, description: 'The invoice posting record', schema: postingRecordSchema }],
  errors: [
    { status: 400, description: 'Invalid invoice id' },
    { status: 403, description: 'Organization outside the caller scope' },
    { status: 404, description: 'The invoice has not been posted (POSTING_NOT_FOUND)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales Invoice GL Posting',
  summary: 'Sales invoice posting record',
  methods: { GET: getDoc },
}

export { GET }
