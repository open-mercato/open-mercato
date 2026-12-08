import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { portalQuoteIdParamsSchema, portalQuoteViewStartSchema } from '../../../../../data/validators'
import { classifyQuoteViewer } from '../../../../../lib/quoteViewClassifier'
import {
  enforceQuoteViewRateLimits,
  portalUserRateLimitRules,
  resolveQuoteViewClientIp,
  startRateLimitRules,
} from '../../../../../lib/quoteViewRateLimits'
import { quoteViewEncryptionUnavailableResponse, quoteViewJson, readQuoteViewBody, rejectCrossSiteQuoteViewRequest } from '../../../../../lib/quoteViewRoutes'
import { recordQuoteVisitStart } from '../../../../../lib/quoteViewStart'
import {
  findPortalQuote,
  loadPortalViewer,
  PORTAL_QUOTES_VIEW_FEATURE,
  portalQuoteNotFound,
  type PortalQuoteRouteContext,
  reportPortalQuoteFailure,
  resolvePortalQuoteId,
  resolvePortalQuoteRequest,
  runPortalQuoteOperation,
} from '../../shared'

const logger = createLogger('sales').child({ component: 'portal-quotes' })

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request, routeContext?: PortalQuoteRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const crossSite = rejectCrossSiteQuoteViewRequest(req, translate)
    if (crossSite) return crossSite
    const resolution = await resolvePortalQuoteRequest(req, [PORTAL_QUOTES_VIEW_FEATURE], translate)
    if (!resolution.ok) return resolution.response
    const context = resolution.context
    const rateLimiter = getCachedRateLimiterService()
    const userLimited = await enforceQuoteViewRateLimits(
      rateLimiter,
      portalUserRateLimitRules({ customerUserId: context.auth.sub }),
      translate,
    )
    if (userLimited) return userLimited
    const body = await readQuoteViewBody(req, portalQuoteViewStartSchema, translate)
    if (!body.ok) return body.response
    const input = body.value
    const quoteId = await resolvePortalQuoteId(routeContext)

    return await runPortalQuoteOperation(context.auth, 'sales.portal.quotes.views.start', async () => {
      const viewer = await loadPortalViewer(context)
      const quote = quoteId ? await findPortalQuote(context, viewer, quoteId) : null

      const clientIp = resolveQuoteViewClientIp(req, rateLimiter)
      const limited = await enforceQuoteViewRateLimits(
        rateLimiter,
        startRateLimitRules({ quoteId: quote?.id ?? null, clientIp }),
        translate,
      )
      if (limited) return limited
      if (!quote) return portalQuoteNotFound(translate)

      const viewerClass = classifyQuoteViewer({
        userAgent: req.headers.get('user-agent'),
        webdriver: input.webdriver ?? null,
        isOwn: false,
      })
      return recordQuoteVisitStart({
        em: context.em,
        quote,
        viewerClass,
        body: input,
        channel: 'portal',
        customerUserId: context.auth.sub,
        viewerLabel: viewer.displayName,
        viewerPersonEntityId: context.auth.personEntityId ?? null,
      })
    })
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.portal_quotes_view_start_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.portal_quotes.view_start_failed', { err })
    reportPortalQuoteFailure(err, 'sales.portal_quotes_view_start_failed')
    return quoteViewJson(
      { error: translate('sales.quote_views.errors.startFailed', 'The visit could not be recorded.') },
      500,
    )
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Start a portal quote visit',
  pathParams: portalQuoteIdParamsSchema,
  methods: {
    POST: {
      summary: 'Start a customer portal quote visit',
      description:
        'Customer portal session required (portal.quotes.view). Records one visit linked to the portal user when the organization enabled view tracking. Answers 204 when nothing is recorded.',
      requestBody: { contentType: 'application/json', schema: portalQuoteViewStartSchema },
      responses: [
        {
          status: 201,
          description: 'Visit recorded',
          schema: z.object({ viewId: z.string().uuid(), secret: z.string(), pulseSeconds: z.number().int() }),
        },
        { status: 204, description: 'Nothing recorded' },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 401, description: 'No customer session', schema: errorSchema },
        { status: 403, description: 'Cross-site request or missing portal.quotes.view', schema: errorSchema },
        { status: 404, description: 'Quote not found or not addressed to the user', schema: errorSchema },
        { status: 413, description: 'Payload too large', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 500, description: 'The visit could not be recorded', schema: errorSchema },
        { status: 503, description: 'Customer session could not be validated or rate limiter unavailable', schema: errorSchema },
      ],
    },
  },
}
