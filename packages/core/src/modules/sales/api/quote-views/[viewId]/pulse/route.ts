import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { quoteViewIdParamSchema, quoteViewPulseSchema } from '../../../../data/validators'
import {
  enforceQuoteViewRateLimits,
  pulseRateLimitRules,
  resolveQuoteViewClientIp,
} from '../../../../lib/quoteViewRateLimits'
import {
  quoteViewError,
  quoteViewJson,
  readQuoteViewBody,
  rejectCrossSiteQuoteViewRequest,
} from '../../../../lib/quoteViewRoutes'
import { reportQuoteViewFailure } from '../../../../lib/quoteViewStaffAccess'
import { applyQuoteViewPulse, hashQuoteViewSecret } from '../../../../lib/quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-views' })

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request, ctx: { params: { viewId: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const crossSite = rejectCrossSiteQuoteViewRequest(req, translate)
    if (crossSite) return crossSite
    const body = await readQuoteViewBody(req, quoteViewPulseSchema, translate)
    if (!body.ok) return body.response
    const viewId = quoteViewIdParamSchema.safeParse(ctx.params?.viewId)
    if (!viewId.success) return quoteViewJson({ accepted: false })

    const rateLimiter = getCachedRateLimiterService()
    const clientIp = resolveQuoteViewClientIp(req, rateLimiter)
    const limited = await enforceQuoteViewRateLimits(
      rateLimiter,
      pulseRateLimitRules({ viewId: viewId.data, clientIp }),
      translate,
    )
    if (limited) return limited

    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const accepted = await applyQuoteViewPulse(em, {
      viewId: viewId.data,
      secretHash: hashQuoteViewSecret(body.value.secret),
      activeSeconds: body.value.activeSeconds,
      tabSeconds: body.value.tabSeconds,
      maxScrollPercent: body.value.maxScrollPercent,
      printed: body.value.printed === true,
    })
    return quoteViewJson({ accepted })
  } catch (err) {
    logger.error('sales.quote_view.pulse_failed', { err })
    reportQuoteViewFailure(err, 'sales.quote_view_pulse_failed')
    return quoteViewError(translate, 503, 'sales.quote_views.errors.pulseFailed', 'The visit could not be updated.')
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Quote visit pulse',
  pathParams: z.object({ viewId: z.string() }),
  methods: {
    POST: {
      summary: 'Report reading progress of an open quote visit',
      description: 'Anonymous. Authenticated by the visit secret. A wrong id or secret answers accepted: false.',
      requestBody: { contentType: 'application/json', schema: quoteViewPulseSchema },
      responses: [{ status: 200, description: 'Pulse processed', schema: z.object({ accepted: z.boolean() }) }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 403, description: 'Cross-site request', schema: errorSchema },
        { status: 413, description: 'Payload too large', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 503, description: 'The pulse could not be stored', schema: errorSchema },
      ],
    },
  },
}
