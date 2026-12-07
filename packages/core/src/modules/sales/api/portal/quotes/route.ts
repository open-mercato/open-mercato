import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { SalesQuote } from '../../../data/entities'
import { portalQuoteListQuerySchema } from '../../../data/validators'
import { buildPortalQuoteFilter } from '../../../lib/portalQuoteVisibility'
import { quoteViewEncryptionUnavailableResponse, quoteViewError, quoteViewJson } from '../../../lib/quoteViewRoutes'
import {
  loadPortalViewer,
  PORTAL_QUOTES_VIEW_FEATURE,
  reportPortalQuoteFailure,
  resolvePortalQuoteRequest,
  runPortalQuoteOperation,
} from './shared'

const logger = createLogger('sales').child({ component: 'portal-quotes' })

export const metadata = {
  GET: { requireAuth: false },
}

function serializePortalQuoteListItem(quote: SalesQuote, now: Date) {
  return {
    id: quote.id,
    quoteNumber: quote.quoteNumber,
    status: quote.status ?? null,
    sentAt: quote.sentAt ? quote.sentAt.toISOString() : null,
    validUntil: quote.validUntil ? quote.validUntil.toISOString() : null,
    grandTotalGrossAmount: quote.grandTotalGrossAmount,
    currencyCode: quote.currencyCode,
    isExpired: !!quote.validUntil && quote.validUntil.getTime() < now.getTime(),
  }
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const resolution = await resolvePortalQuoteRequest(req, [PORTAL_QUOTES_VIEW_FEATURE], translate)
    if (!resolution.ok) return resolution.response
    const query = portalQuoteListQuerySchema.safeParse(buildQueryParams(new URL(req.url).searchParams))
    if (!query.success) {
      return quoteViewError(translate, 400, 'sales.portal.quotes.errors.invalidQuery', 'Invalid query parameters.')
    }
    const context = resolution.context
    const { page, pageSize } = query.data
    return await runPortalQuoteOperation(context.auth, 'sales.portal.quotes.list', async () => {
      const viewer = await loadPortalViewer(context)
      const visibility = await buildPortalQuoteFilter(context.em, viewer, context.container)
      if (!visibility) return quoteViewJson({ items: [], total: 0, page, pageSize })
      const where = {
        $and: [
          {
            tenantId: context.auth.tenantId,
            organizationId: context.auth.orgId,
            deletedAt: null,
            sentAt: { $ne: null },
          },
          visibility,
        ],
      }
      const scope = { tenantId: context.auth.tenantId, organizationId: context.auth.orgId }
      const [total, quotes] = await Promise.all([
        context.em.count(SalesQuote, where),
        findWithDecryption(
          context.em,
          SalesQuote,
          where,
          {
            fields: ['id', 'quoteNumber', 'status', 'sentAt', 'validUntil', 'grandTotalGrossAmount', 'currencyCode'],
            orderBy: { sentAt: 'desc', id: 'desc' },
            limit: pageSize,
            offset: (page - 1) * pageSize,
          },
          scope,
        ),
      ])
      const now = new Date()
      return quoteViewJson({
        items: quotes.map((quote) => serializePortalQuoteListItem(quote, now)),
        total,
        page,
        pageSize,
      })
    })
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.portal_quotes_list_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.portal_quotes.list_failed', { err })
    reportPortalQuoteFailure(err, 'sales.portal_quotes_list_failed')
    return quoteViewError(translate, 500, 'sales.portal.quotes.errors.loadFailed', 'Failed to load quotes.')
  }
}

const errorSchema = z.object({ error: z.string() })

const listItemSchema = z.object({
  id: z.string().uuid(),
  quoteNumber: z.string(),
  status: z.string().nullable(),
  sentAt: z.string().nullable(),
  validUntil: z.string().nullable(),
  grandTotalGrossAmount: z.string(),
  currencyCode: z.string(),
  isExpired: z.boolean(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Customer portal quotes',
  methods: {
    GET: {
      summary: 'List the quotes sent to the signed-in portal user',
      description:
        'Customer portal session required (portal.quotes.view). Lists sent quotes addressed to the user: the user is the person customer, the contact of a company quote, or the company quote was sent to their email. Ordered by sent date, newest first.',
      query: portalQuoteListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Quotes',
          schema: z.object({
            items: z.array(listItemSchema),
            total: z.number().int(),
            page: z.number().int(),
            pageSize: z.number().int(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'No customer session', schema: errorSchema },
        { status: 403, description: 'Missing portal.quotes.view', schema: errorSchema },
        { status: 404, description: 'Customer accounts module disabled', schema: errorSchema },
        { status: 500, description: 'The quotes could not be loaded', schema: errorSchema },
        { status: 503, description: 'Customer session could not be validated', schema: errorSchema },
      ],
    },
  },
}
