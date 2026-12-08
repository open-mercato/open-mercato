import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { withAdvisoryXactLock, AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { quoteViewDiscardSchema, quoteViewIdParamSchema } from '../../../../data/validators'
import {
  discardRateLimitRules,
  enforceQuoteViewRateLimits,
  resolveQuoteViewClientIp,
} from '../../../../lib/quoteViewRateLimits'
import {
  quoteViewChoiceNotSaved,
  quoteViewEncryptionUnavailableResponse,
  quoteViewNoContent,
  quoteViewNotFound,
  readQuoteViewBody,
  rejectCrossSiteQuoteViewRequest,
} from '../../../../lib/quoteViewRoutes'
import { reportQuoteViewFailure } from '../../../../lib/quoteViewStaffAccess'
import {
  findQuoteViewForDiscard,
  quoteViewLockKey,
  quoteViewSecretMatches,
  QUOTE_VIEW_LOCK_WAIT_MS,
  storeObjectionAndDiscardOpenVisits,
} from '../../../../lib/quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-views' })

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request, ctx: { params: { viewId: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const crossSite = rejectCrossSiteQuoteViewRequest(req, translate)
    if (crossSite) return crossSite
    const body = await readQuoteViewBody(req, quoteViewDiscardSchema, translate)
    if (!body.ok) return body.response

    const rateLimiter = getCachedRateLimiterService()
    const clientIp = resolveQuoteViewClientIp(req, rateLimiter)
    const viewId = quoteViewIdParamSchema.safeParse(ctx.params?.viewId)
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const view = viewId.success ? await findQuoteViewForDiscard(em, viewId.data) : null

    const limited = await enforceQuoteViewRateLimits(
      rateLimiter,
      discardRateLimitRules({ quoteId: view?.quoteId ?? null, clientIp }),
      translate,
    )
    if (limited) return limited
    if (!view) return quoteViewNotFound(translate)
    if (!quoteViewSecretMatches(body.value.secret, view.secretHash)) return quoteViewNoContent()

    try {
      await withAdvisoryXactLock(
        em,
        quoteViewLockKey(view.quoteId),
        (txEm) =>
          storeObjectionAndDiscardOpenVisits(txEm, {
            tenantId: view.tenantId,
            organizationId: view.organizationId,
            quoteId: view.quoteId,
            channel: view.channel,
            customerUserId: view.customerUserId,
          }),
        { waitDeadlineMs: QUOTE_VIEW_LOCK_WAIT_MS },
      )
    } catch (lockError) {
      if (lockError instanceof AdvisoryLockUnavailableError) {
        logger.info('sales.quote_view.discard_lock_unavailable', { reason: lockError.reason, quoteId: view.quoteId })
        return quoteViewChoiceNotSaved(translate)
      }
      throw lockError
    }
    return quoteViewNoContent()
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.quote_view_discard_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.quote_view.discard_failed', { err })
    reportQuoteViewFailure(err, 'sales.quote_view_discard_failed')
    return quoteViewChoiceNotSaved(translate)
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Discard a quote visit',
  pathParams: z.object({ viewId: z.string() }),
  methods: {
    POST: {
      summary: 'Object to recording from an open quote visit',
      description:
        'Anonymous. Authenticated by the visit secret. Stores an objection and deletes the open visits of that quote and channel. A known visit with a wrong secret answers 204 without writing. An unknown visit (for example already erased) answers 404; the client then stores the objection through the objection route.',
      requestBody: { contentType: 'application/json', schema: quoteViewDiscardSchema },
      responses: [{ status: 204, description: 'Objection stored, or wrong secret for a known visit' }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 403, description: 'Cross-site request', schema: errorSchema },
        { status: 404, description: 'Unknown visit', schema: errorSchema },
        { status: 413, description: 'Payload too large', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 503, description: 'The choice may not have been saved; retry', schema: errorSchema },
      ],
    },
  },
}
