import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  billingDetailMetadata,
  billingRouteError,
  loadCreditMemoDetail,
  type BillingRouteHandlerContext,
} from '../../../lib/billingDocumentDetail'
import { billingErrorSchema, creditMemoDetailSchema } from '../../../lib/billingDocumentSchemas'

export const metadata = billingDetailMetadata('credit_memo')

export async function GET(req: Request, handlerContext: BillingRouteHandlerContext) {
  try {
    return NextResponse.json(await loadCreditMemoDetail(req, handlerContext))
  } catch (error) {
    return billingRouteError(error, 'sales.credit_memo_detail_failed')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Read one credit memo with its lines, related documents and totals',
  methods: {
    GET: {
      summary: 'Read one credit memo: lines, related documents, totals, the recurring period that generated it, and whether the caller can manage it',
      responses: [
        { status: 200, description: 'Credit memo detail', schema: creditMemoDetailSchema },
        { status: 401, description: 'Unauthorized', schema: billingErrorSchema },
        { status: 403, description: 'Forbidden', schema: billingErrorSchema },
        { status: 404, description: 'Credit memo not found', schema: billingErrorSchema },
      ],
    },
  },
}
