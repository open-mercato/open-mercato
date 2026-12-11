import { DEAL_TYPE_ROUTE_KIND } from '../../../lib/dealTypeConstants'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dictionaryListResponseSchema, dictionaryQuerySchema, readCustomerDictionary } from '../../dictionaries/[kind]/route'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
}

export async function GET(req: Request) {
  return readCustomerDictionary(req, DEAL_TYPE_ROUTE_KIND)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Deal type options',
  methods: {
    GET: {
      summary: 'List deal type options',
      description: 'Returns the effective deal type vocabulary for the selected organization. Local entries take precedence over inherited entries.',
      query: dictionaryQuerySchema,
      responses: [{ status: 200, description: 'Deal type options', schema: dictionaryListResponseSchema }],
    },
  },
}
