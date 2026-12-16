import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { listSettingsAccountOptions } from '../../../lib/settingsAccounts'
import { resolveSettingsContext, settingsErrorResponse } from '../../../lib/settingsContext'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.settings.manage'] },
}

const accountOptionsQuerySchema = z.object({
  search: z.string().max(200).optional(),
  id: z.uuid().optional(),
})

const accountOptionsResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      number: z.string(),
      description: z.string().nullable(),
    }),
  ),
})

async function GET(req: Request) {
  try {
    const context = await resolveSettingsContext(req)
    const url = new URL(req.url)
    const { search, id } = accountOptionsQuerySchema.parse({
      search: url.searchParams.get('search') ?? undefined,
      id: url.searchParams.get('id') ?? undefined,
    })
    const em = context.container.resolve('em') as EntityManager
    const items = await listSettingsAccountOptions(em, context.scope, search, id)
    return NextResponse.json({ items })
  } catch (err) {
    return settingsErrorResponse(err, 'sales_invoices_gl_posting.settings.accounts.GET')
  }
}

const getDoc: OpenApiMethodDoc = {
  summary: 'List the ledger accounts the sales invoice posting settings of the selected organization can use',
  tags: ['Sales Invoice GL Posting'],
  query: accountOptionsQuerySchema,
  responses: [
    {
      status: 200,
      description: 'Active ledger accounts of the selected organization, at most 50, ordered by number',
      schema: accountOptionsResponseSchema,
    },
  ],
  errors: [
    { status: 400, description: 'Invalid query' },
    { status: 403, description: 'Organization outside the caller scope' },
    { status: 422, description: 'No organization selected (ORGANIZATION_REQUIRED)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales Invoice GL Posting',
  summary: 'Ledger account options for the sales invoice GL posting settings',
  methods: {
    GET: getDoc,
  },
}

export { GET }
