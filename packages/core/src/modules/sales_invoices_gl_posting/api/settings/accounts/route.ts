import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { listSettingsAccountOptions } from '../../../lib/settingsAccounts'
import { resolveScopedRouteContext, routeErrorResponse } from '../../../lib/routeContext'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.settings.manage'] },
}

const ACCOUNT_OPTIONS_ERRORS = {
  busy: {
    key: 'sales_invoices_gl_posting.errors.settingsBusy',
    fallback: 'The settings are being saved by someone else. Try again.',
  },
  invalid: {
    key: 'sales_invoices_gl_posting.errors.invalidRequest',
    fallback: 'The settings request is invalid.',
  },
  failureCode: 'sales_invoices_gl_posting.settings_route_failed',
}

const accountOptionsQuerySchema = z.object({
  search: z.string().max(200).optional(),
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
    const context = await resolveScopedRouteContext(req)
    const url = new URL(req.url)
    const { search } = accountOptionsQuerySchema.parse({ search: url.searchParams.get('search') ?? undefined })
    const em = context.container.resolve('em') as EntityManager
    const items = await listSettingsAccountOptions(em, context.scope, search)
    return NextResponse.json({ items })
  } catch (err) {
    return routeErrorResponse(err, 'sales_invoices_gl_posting.settings.accounts.GET', ACCOUNT_OPTIONS_ERRORS)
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
