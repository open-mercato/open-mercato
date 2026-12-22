import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  billingDetailMetadata,
  billingRouteError,
  loadInvoiceDetail,
  type BillingRouteHandlerContext,
} from '../../../lib/billingDocumentDetail'
import { billingErrorSchema, invoiceDetailSchema } from '../../../lib/billingDocumentSchemas'

export const metadata = billingDetailMetadata('invoice')

export async function GET(req: Request, handlerContext: BillingRouteHandlerContext) {
  try {
    return NextResponse.json(await loadInvoiceDetail(req, handlerContext))
  } catch (error) {
    return billingRouteError(error, 'sales.invoice_detail_failed')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Read one invoice with its lines, related documents and totals',
  methods: {
    GET: {
      summary: 'Read one invoice: lines, related documents, totals, the recurring period that generated it, and whether the caller can manage it',
      responses: [
        { status: 200, description: 'Invoice detail', schema: invoiceDetailSchema },
        { status: 401, description: 'Unauthorized', schema: billingErrorSchema },
        { status: 403, description: 'Forbidden', schema: billingErrorSchema },
        { status: 404, description: 'Invoice not found', schema: billingErrorSchema },
      ],
    },
  },
}
