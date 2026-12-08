import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveDocumentLogoUrl } from '@open-mercato/core/modules/directory/lib/documentLogo'
import { SalesQuoteAdjustment, SalesQuoteLine } from '../../../../data/entities'
import { portalQuoteIdParamsSchema } from '../../../../data/validators'
import { serializePublicQuote } from '../../../../lib/publicQuoteSerializer'
import { quoteViewEncryptionUnavailableResponse, quoteViewError, quoteViewJson } from '../../../../lib/quoteViewRoutes'
import {
  findPortalQuote,
  loadPortalViewer,
  loadPortalViewTracking,
  PORTAL_QUOTES_ACCEPT_FEATURE,
  PORTAL_QUOTES_VIEW_FEATURE,
  portalQuoteNotFound,
  type PortalQuoteRouteContext,
  reportPortalQuoteFailure,
  resolvePortalQuoteId,
  resolvePortalQuoteRequest,
  runPortalQuoteOperation,
} from '../shared'

const logger = createLogger('sales').child({ component: 'portal-quotes' })

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request, routeContext?: PortalQuoteRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const resolution = await resolvePortalQuoteRequest(req, [PORTAL_QUOTES_VIEW_FEATURE], translate)
    if (!resolution.ok) return resolution.response
    const context = resolution.context
    const quoteId = await resolvePortalQuoteId(routeContext)
    if (!quoteId) return portalQuoteNotFound(translate)
    return await runPortalQuoteOperation(context.auth, 'sales.portal.quotes.detail', async () => {
      const viewer = await loadPortalViewer(context)
      const quote = await findPortalQuote(context, viewer, quoteId)
      if (!quote) return portalQuoteNotFound(translate)

      const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }
      const [lines, adjustments, organization, canUseAccept] = await Promise.all([
        findWithDecryption(
          context.em,
          SalesQuoteLine,
          { quote: quote.id, ...scope, deletedAt: null },
          { orderBy: { lineNumber: 'asc' } },
          scope,
        ),
        findWithDecryption(
          context.em,
          SalesQuoteAdjustment,
          { quote: quote.id, ...scope },
          { orderBy: { position: 'asc' } },
          scope,
        ),
        findOneWithDecryption(
          context.em,
          Organization,
          { id: quote.organizationId, tenant: quote.tenantId, deletedAt: null },
          {},
          scope,
        ),
        context.rbac.userHasAllFeatures(context.auth.sub, [PORTAL_QUOTES_ACCEPT_FEATURE], {
          tenantId: context.auth.tenantId,
          organizationId: context.auth.orgId,
        }),
      ])

      const sellerName = organization?.name?.trim() ?? ''
      const [viewTracking, logoUrl] = await Promise.all([
        loadPortalViewTracking({
          em: context.em,
          quote: { id: quote.id, ...scope },
          customerUserId: context.auth.sub,
          controllerName: sellerName,
        }),
        organization
          ? resolveDocumentLogoUrl(context.em, quote.organizationId, { tenantId: quote.tenantId, organization })
          : Promise.resolve(null),
      ])
      const serialized = serializePublicQuote({ quote, lines, adjustments })
      const canAccept = canUseAccept && (quote.status ?? null) === 'sent' && !serialized.isExpired
      return quoteViewJson({
        ...serialized,
        id: quote.id,
        canAccept,
        viewTracking,
        seller: {
          name: sellerName,
          logoUrl,
          logoPreserveAspectRatio: organization?.logoPreserveAspectRatio ?? false,
        },
      })
    })
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.portal_quotes_detail_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.portal_quotes.detail_failed', { err })
    reportPortalQuoteFailure(err, 'sales.portal_quotes_detail_failed')
    return quoteViewError(translate, 500, 'sales.quotes.public.failed', 'Failed to load quote.')
  }
}

const errorSchema = z.object({ error: z.string() })

const portalQuoteDetailSchema = z
  .object({
    id: z.string().uuid(),
    canAccept: z.boolean(),
    quote: z.record(z.string(), z.unknown()),
    lines: z.array(z.record(z.string(), z.unknown())),
    adjustments: z.array(z.record(z.string(), z.unknown())),
    isExpired: z.boolean(),
    viewTracking: z.object({
      mode: z.enum(['off', 'notice', 'consent']),
      controllerName: z.string(),
      privacyPolicyUrl: z.string().nullable(),
      retentionDays: z.number().int(),
      objected: z.boolean(),
    }),
    seller: z.object({
      name: z.string(),
      logoUrl: z.string().nullable(),
      logoPreserveAspectRatio: z.boolean(),
    }),
  })
  .describe('The body of GET /api/sales/quotes/public/{token} plus id and canAccept.')

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Customer portal quote',
  pathParams: portalQuoteIdParamsSchema,
  methods: {
    GET: {
      summary: 'Get a quote addressed to the signed-in portal user',
      description:
        'Customer portal session required (portal.quotes.view). canAccept is true when the quote is sent, not expired and the user holds portal.quotes.accept. viewTracking.objected covers this user\'s portal objection and any public-link objection.',
      responses: [{ status: 200, description: 'Quote details', schema: portalQuoteDetailSchema }],
      errors: [
        { status: 401, description: 'No customer session', schema: errorSchema },
        { status: 403, description: 'Missing portal.quotes.view', schema: errorSchema },
        { status: 404, description: 'Quote not found or not addressed to the user', schema: errorSchema },
        { status: 500, description: 'The quote could not be loaded', schema: errorSchema },
        { status: 503, description: 'Customer session could not be validated', schema: errorSchema },
      ],
    },
  },
}
