import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { checkRateLimit, rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { portalQuoteIdParamsSchema } from '../../../../../data/validators'
import { quoteViewCrudErrorJson, quoteViewEncryptionUnavailableResponse } from '../../../../../lib/quoteViewRoutes'
import { acceptSentQuote, finishQuoteAcceptance } from '../../../../../lib/quoteAcceptance'
import {
  PORTAL_QUOTES_ACCEPT_FEATURE,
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

const portalQuoteAcceptRateLimitConfig = readEndpointRateLimitConfig('SALES_QUOTES_PORTAL_ACCEPT', {
  points: 10,
  duration: 60,
  blockDuration: 300,
  keyPrefix: 'sales_quote_portal_accept',
})

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const

export async function POST(req: Request, routeContext?: PortalQuoteRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    if (isCrossSiteBrowserRequest(req)) {
      return NextResponse.json(
        { error: translate('sales.quotes.accept.forbidden', 'Cross-site quote acceptance is not allowed.') },
        { status: 403, headers: NO_STORE_HEADERS },
      )
    }
    const resolution = await resolvePortalQuoteRequest(req, [PORTAL_QUOTES_ACCEPT_FEATURE], translate)
    if (!resolution.ok) return resolution.response
    const context = resolution.context
    const quoteId = await resolvePortalQuoteId(routeContext)
    if (!quoteId) return portalQuoteNotFound(translate)

    const rateLimiterService = getCachedRateLimiterService()
    if (rateLimiterService) {
      const limited = await checkRateLimit(
        rateLimiterService,
        portalQuoteAcceptRateLimitConfig,
        context.auth.sub,
        translate('api.errors.rateLimit', 'Too many requests. Please try again later.'),
      )
      if (limited) return limited
    }

    const commandBus = context.container.resolve('commandBus') as CommandBus
    const { orderId, orderNumber } = await runPortalQuoteOperation(context.auth, 'sales.portal.quotes.accept', async () => {
      const accepted = await context.em.fork().transactional((trx) =>
        acceptSentQuote(
          trx,
          { kind: 'portal', quoteId, auth: context.auth },
          { tenantId: context.auth.tenantId, organizationId: context.auth.orgId },
          { commandBus, container: context.container, request: req },
        ),
      )
      return finishQuoteAcceptance(context.container, accepted)
    })
    return NextResponse.json({ orderId, orderNumber }, { headers: NO_STORE_HEADERS })
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.portal_quotes_accept_encryption_unavailable')
    if (unavailable) return unavailable
    if (isCrudHttpError(err)) return quoteViewCrudErrorJson(err, translate)
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status, headers: NO_STORE_HEADERS })
    }
    logger.error('sales.portal_quotes.accept_failed', { err })
    reportPortalQuoteFailure(err, 'sales.portal_quotes_accept_failed')
    return NextResponse.json(
      { error: translate('sales.quotes.accept.failed', 'Failed to accept quote.') },
      { status: 400, headers: NO_STORE_HEADERS },
    )
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Accept a quote in the customer portal',
  pathParams: portalQuoteIdParamsSchema,
  methods: {
    POST: {
      summary: 'Accept a quote addressed to the signed-in portal user and convert it to an order',
      description:
        'Customer portal session required (portal.quotes.accept). Same-origin only. Errors match POST /api/sales/quotes/accept.',
      responses: [
        {
          status: 200,
          description: 'Quote accepted and order created',
          schema: z.object({ orderId: z.string().uuid(), orderNumber: z.string() }),
        },
      ],
      errors: [
        { status: 400, description: 'Expired quote, quote not in the sent status, or the acceptance failed', schema: errorSchema },
        { status: 401, description: 'No customer session', schema: errorSchema },
        { status: 403, description: 'Cross-site request or missing portal.quotes.accept', schema: errorSchema },
        { status: 404, description: 'Quote not found or not addressed to the user', schema: errorSchema },
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
        { status: 503, description: 'Customer session could not be validated', schema: errorSchema },
      ],
    },
  },
}
