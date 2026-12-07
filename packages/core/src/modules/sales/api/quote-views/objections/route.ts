import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { withAdvisoryXactLock, AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { SalesQuoteViewObjection } from '../../../data/entities'
import { quoteViewObjectionSchema, quoteViewObjectionsDeleteQuerySchema } from '../../../data/validators'
import { isForeignTenantActor } from '../../../lib/publicQuoteTenantScope'
import {
  enforceQuoteViewRateLimits,
  objectionRateLimitRules,
  resolveQuoteViewClientIp,
} from '../../../lib/quoteViewRateLimits'
import {
  findQuoteByPublicToken,
  quoteViewChoiceNotSaved,
  quoteViewEncryptionUnavailableResponse,
  quoteViewNoContent,
  quoteViewNotFound,
  quoteViewRouteAuth,
  type QuoteViewRouteContext,
  readQuoteViewBody,
  rejectCrossSiteQuoteViewRequest,
} from '../../../lib/quoteViewRoutes'
import {
  loadQuoteViewScopedDocument,
  QUOTE_VIEW_ALLOW_AGAIN_FEATURES,
  quoteViewStaffErrorResponse,
  reportQuoteViewFailure,
  requireQuoteViewFeatures,
  resolveQuoteViewStaffContext,
  writeQuoteViewAudit,
} from '../../../lib/quoteViewStaffAccess'
import {
  quoteViewLockKey,
  QUOTE_VIEW_LOCK_WAIT_MS,
  storeObjectionAndDiscardOpenVisits,
} from '../../../lib/quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-views' })

export const metadata = {
  POST: { requireAuth: false },
  DELETE: { requireAuth: true, requireFeatures: ['sales.quote_views.manage'] },
}

export async function POST(req: Request, routeContext?: QuoteViewRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const crossSite = rejectCrossSiteQuoteViewRequest(req, translate)
    if (crossSite) return crossSite
    const body = await readQuoteViewBody(req, quoteViewObjectionSchema, translate)
    if (!body.ok) return body.response

    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const quote = await findQuoteByPublicToken(em, body.value.token)

    const rateLimiter = getCachedRateLimiterService()
    const clientIp = resolveQuoteViewClientIp(req, rateLimiter)
    const limited = await enforceQuoteViewRateLimits(
      rateLimiter,
      objectionRateLimitRules({ quoteId: quote?.id ?? null, clientIp }),
      translate,
    )
    if (limited) return limited
    if (!quote) return quoteViewNotFound(translate)

    const auth = quoteViewRouteAuth(routeContext)
    if (isForeignTenantActor(auth, quote.tenantId)) return quoteViewNotFound(translate)

    try {
      await withAdvisoryXactLock(
        em,
        quoteViewLockKey(quote.id),
        (txEm) =>
          storeObjectionAndDiscardOpenVisits(txEm, {
            tenantId: quote.tenantId,
            organizationId: quote.organizationId,
            quoteId: quote.id,
            channel: 'public_link',
            customerUserId: null,
          }),
        { waitDeadlineMs: QUOTE_VIEW_LOCK_WAIT_MS },
      )
    } catch (lockError) {
      if (lockError instanceof AdvisoryLockUnavailableError) {
        logger.info('sales.quote_view.objection_lock_unavailable', { reason: lockError.reason, quoteId: quote.id })
        return quoteViewChoiceNotSaved(translate)
      }
      throw lockError
    }
    return quoteViewNoContent()
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.quote_view_objection_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.quote_view.objection_failed', { err })
    reportQuoteViewFailure(err, 'sales.quote_view_objection_failed')
    return quoteViewChoiceNotSaved(translate)
  }
}

export async function DELETE(req: Request, routeContext?: QuoteViewRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const query = quoteViewObjectionsDeleteQuerySchema.parse(buildQueryParams(new URL(req.url).searchParams))
    const container = await createRequestContainer()
    const ctx = await resolveQuoteViewStaffContext(req, quoteViewRouteAuth(routeContext), translate, container)
    const document = await loadQuoteViewScopedDocument(ctx, 'quote', query.documentId)
    await requireQuoteViewFeatures(ctx, QUOTE_VIEW_ALLOW_AGAIN_FEATURES, document.organizationId)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId: ctx.tenantId, organizationId: document.organizationId, userId: ctx.auth.sub },
      input: {
        resourceKind: 'sales.quote',
        resourceId: document.id,
        operation: 'update',
        mutationPayload: { quoteViewObjections: 'delete' },
      },
    })
    if (!guardResult.ok) return guardResult.response

    const deletedObjections = await ctx.em.transactional((txEm) =>
      txEm.nativeDelete(SalesQuoteViewObjection, {
        tenantId: document.tenantId,
        organizationId: document.organizationId,
        quoteId: document.id,
      }),
    )

    await writeQuoteViewAudit(ctx, {
      commandId: 'sales.quote_views.objections.delete',
      actionLabelKey: 'sales.audit.quoteViews.allowAgain',
      actionLabelFallback: 'Allowed quote view recording again',
      document,
      documentKind: 'quote',
      context: { documentKind: 'quote', documentId: document.id, deletedObjections },
    })
    try {
      await guardResult.runAfterSuccess()
    } catch (callbackError) {
      logger.warn('sales.quote_views.objections.after_success_failed', { err: callbackError })
      reportQuoteViewFailure(callbackError, 'sales.quote_views_objections_after_success_failed')
    }
    return NextResponse.json({ deletedObjections })
  } catch (err) {
    return quoteViewStaffErrorResponse(err, translate, 'sales.quote_views_objections_delete')
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Quote view tracking objections',
  methods: {
    POST: {
      summary: 'Object to quote view recording through a public link',
      description:
        'Anonymous. Stores a public-link objection for the quote and deletes its visits seen in the last 30 minutes.',
      requestBody: { contentType: 'application/json', schema: quoteViewObjectionSchema },
      responses: [{ status: 204, description: 'Objection stored' }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 403, description: 'Cross-site request', schema: errorSchema },
        { status: 404, description: 'Unknown token, or a session of another tenant', schema: errorSchema },
        { status: 413, description: 'Payload too large', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 503, description: 'The choice may not have been saved; retry', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Allow quote view recording again',
      description: 'Deletes the stored objections of a quote. Requires sales.quote_views.manage and sales.quotes.manage in the quote organization.',
      query: quoteViewObjectionsDeleteQuerySchema,
      responses: [
        { status: 200, description: 'Objections deleted', schema: z.object({ deletedObjections: z.number().int() }) },
      ],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Quote not found', schema: errorSchema },
        { status: 500, description: 'The request could not be completed', schema: errorSchema },
      ],
    },
  },
}
