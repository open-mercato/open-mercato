import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withAdvisoryXactLock, AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { portalQuoteIdParamsSchema, portalQuoteViewObjectionSchema } from '../../../../../data/validators'
import {
  enforceQuoteViewRateLimits,
  portalUserRateLimitRules,
  objectionRateLimitRules,
  resolveQuoteViewClientIp,
} from '../../../../../lib/quoteViewRateLimits'
import {
  quoteViewChoiceNotSaved,
  quoteViewEncryptionUnavailableResponse,
  quoteViewNoContent,
  readQuoteViewBody,
  rejectCrossSiteQuoteViewRequest,
} from '../../../../../lib/quoteViewRoutes'
import {
  quoteViewLockKey,
  QUOTE_VIEW_LOCK_WAIT_MS,
  storeObjectionAndDiscardOpenVisits,
} from '../../../../../lib/quoteViewTracking'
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
    const body = await readQuoteViewBody(req, portalQuoteViewObjectionSchema, translate)
    if (!body.ok) return body.response
    const quoteId = await resolvePortalQuoteId(routeContext)

    return await runPortalQuoteOperation(context.auth, 'sales.portal.quotes.objections.create', async () => {
      const viewer = await loadPortalViewer(context)
      const quote = quoteId ? await findPortalQuote(context, viewer, quoteId) : null

      const clientIp = resolveQuoteViewClientIp(req, rateLimiter)
      const limited = await enforceQuoteViewRateLimits(
        rateLimiter,
        objectionRateLimitRules({ quoteId: quote?.id ?? null, clientIp }),
        translate,
      )
      if (limited) return limited
      if (!quote) return portalQuoteNotFound(translate)

      try {
        await withAdvisoryXactLock(
          context.em,
          quoteViewLockKey(quote.id),
          (txEm) =>
            storeObjectionAndDiscardOpenVisits(txEm, {
              tenantId: quote.tenantId,
              organizationId: quote.organizationId,
              quoteId: quote.id,
              channel: 'portal',
              customerUserId: context.auth.sub,
            }),
          { waitDeadlineMs: QUOTE_VIEW_LOCK_WAIT_MS },
        )
      } catch (lockError) {
        if (lockError instanceof AdvisoryLockUnavailableError) {
          logger.info('sales.portal_quotes.objection_lock_unavailable', { reason: lockError.reason, quoteId: quote.id })
          return quoteViewChoiceNotSaved(translate)
        }
        throw lockError
      }
      return quoteViewNoContent()
    })
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.portal_quotes_objection_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.portal_quotes.objection_failed', { err })
    reportPortalQuoteFailure(err, 'sales.portal_quotes_objection_failed')
    return quoteViewChoiceNotSaved(translate)
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Object to portal quote view recording',
  pathParams: portalQuoteIdParamsSchema,
  methods: {
    POST: {
      summary: 'Stop recording portal visits of a quote for the signed-in portal user',
      description:
        'Customer portal session required (portal.quotes.view). Stores a portal objection for the user and deletes their visits of the quote seen in the last 30 minutes. Send an empty JSON object.',
      requestBody: { contentType: 'application/json', schema: portalQuoteViewObjectionSchema },
      responses: [{ status: 204, description: 'Objection stored' }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 401, description: 'No customer session', schema: errorSchema },
        { status: 403, description: 'Cross-site request or missing portal.quotes.view', schema: errorSchema },
        { status: 404, description: 'Quote not found or not addressed to the user', schema: errorSchema },
        { status: 413, description: 'Payload too large', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 503, description: 'The choice may not have been saved, or the customer session could not be validated', schema: errorSchema },
      ],
    },
  },
}
