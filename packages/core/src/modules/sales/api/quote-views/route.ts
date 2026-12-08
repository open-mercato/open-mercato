import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAdvisoryXactLock, AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { NextResponse } from 'next/server'
import { SalesQuoteView } from '../../data/entities'
import {
  quoteViewAccessQuerySchema,
  quoteViewDocumentKindSchema,
  quoteViewDocumentQuerySchema,
  quoteViewEraseQuerySchema,
  quoteViewListQuerySchema,
  quoteViewStartSchema,
} from '../../data/validators'
import { emitSalesEvent } from '../../events'
import { isForeignTenantActor } from '../../lib/publicQuoteTenantScope'
import { classifyQuoteViewer, isOwnStaffViewer } from '../../lib/quoteViewClassifier'
import {
  enforceQuoteViewRateLimits,
  resolveQuoteViewClientIp,
  startRateLimitRules,
} from '../../lib/quoteViewRateLimits'
import { maybeEnqueueQuoteViewPurge } from '../../lib/quoteViewRetention'
import {
  findQuoteByPublicToken,
  quoteViewEncryptionUnavailableResponse,
  quoteViewJson,
  quoteViewNoContent,
  quoteViewNotFound,
  quoteViewRouteAuth,
  type QuoteViewRouteContext,
  readQuoteViewBody,
  rejectCrossSiteQuoteViewRequest,
} from '../../lib/quoteViewRoutes'
import {
  loadQuoteViewScopedDocument,
  quoteViewDocumentFeature,
  quoteViewDocumentVisitsWhere,
  quoteViewStaffErrorResponse,
  reportQuoteViewFailure,
  requireQuoteViewFeatures,
  quoteViewEraseFeatures,
  resolveQuoteViewDocumentCapabilities,
  resolveQuoteViewStaffContext,
  writeQuoteViewAudit,
} from '../../lib/quoteViewStaffAccess'
import {
  loadQuoteCustomerSettings,
  loadQuoteViewSummary,
  quoteViewLockKey,
  QUOTE_VIEW_LOCK_WAIT_MS,
  QUOTE_VIEW_PULSE_SECONDS,
  serializeQuoteViewItem,
  startQuoteVisit,
} from '../../lib/quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-views' })

export const metadata = {
  POST: { requireAuth: false },
  GET: { requireAuth: true, requireFeatures: ['sales.quote_views.view'] },
  DELETE: { requireAuth: true, requireFeatures: ['sales.quote_views.manage'] },
}

export async function POST(req: Request, routeContext?: QuoteViewRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const crossSite = rejectCrossSiteQuoteViewRequest(req, translate)
    if (crossSite) return crossSite
    const body = await readQuoteViewBody(req, quoteViewStartSchema, translate)
    if (!body.ok) return body.response
    const input = body.value

    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const quote = await findQuoteByPublicToken(em, input.token)

    const rateLimiter = getCachedRateLimiterService()
    const clientIp = resolveQuoteViewClientIp(req, rateLimiter)
    const limited = await enforceQuoteViewRateLimits(
      rateLimiter,
      startRateLimitRules({ quoteId: quote?.id ?? null, clientIp }),
      translate,
    )
    if (limited) return limited
    if (!quote) return quoteViewNotFound(translate)

    const auth = quoteViewRouteAuth(routeContext)
    if (isForeignTenantActor(auth, quote.tenantId)) return quoteViewNotFound(translate)

    const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }
    const isOwn = auth
      ? await isOwnStaffViewer({ auth, container, request: req, quote: scope })
      : false
    const viewerClass = classifyQuoteViewer({
      userAgent: req.headers.get('user-agent'),
      webdriver: input.webdriver ?? null,
      isOwn,
    })
    const settings = await loadQuoteCustomerSettings(em, scope)

    const skip =
      viewerClass !== 'human' ||
      settings.trackingMode === 'off' ||
      (settings.trackingMode === 'consent' && input.consent !== true) ||
      !quote.sentAt
    if (skip) {
      await maybeEnqueueQuoteViewPurge(em, scope)
      return quoteViewNoContent()
    }

    let outcome: Awaited<ReturnType<typeof startQuoteVisit>>
    try {
      outcome = await withAdvisoryXactLock(
        em,
        quoteViewLockKey(quote.id),
        (txEm) =>
          startQuoteVisit(txEm, {
            quote: { id: quote.id, ...scope },
            channel: 'public_link',
            recordingMode: settings.trackingMode === 'consent' ? 'consent' : 'notice',
            counters: {
              activeSeconds: input.activeSeconds,
              tabSeconds: input.tabSeconds,
              maxScrollPercent: input.maxScrollPercent,
            },
            printed: input.printed === true,
          }),
        { waitDeadlineMs: QUOTE_VIEW_LOCK_WAIT_MS },
      )
    } catch (lockError) {
      if (lockError instanceof AdvisoryLockUnavailableError) {
        logger.info('sales.quote_view.start_lock_unavailable', { reason: lockError.reason, quoteId: quote.id })
        return quoteViewNoContent()
      }
      throw lockError
    }

    if (outcome.outcome !== 'created') {
      if (outcome.outcome === 'cap_reached') {
        logger.info('sales.quote_view.cap_reached', { quoteId: quote.id, organizationId: quote.organizationId })
      }
      await maybeEnqueueQuoteViewPurge(em, scope)
      return quoteViewNoContent()
    }

    try {
      await emitSalesEvent(
        'sales.quote.viewed',
        {
          quoteId: quote.id,
          viewId: outcome.viewId,
          channel: 'public_link',
          isFirstView: outcome.isFirstView,
          organizationId: quote.organizationId,
          tenantId: quote.tenantId,
        },
        { tenantId: quote.tenantId, organizationId: quote.organizationId },
      )
    } catch (emitError) {
      logger.warn('sales.quote_view.viewed_emit_failed', { err: emitError, quoteId: quote.id })
      reportQuoteViewFailure(emitError, 'sales.quote_view_viewed_emit_failed')
    }
    await maybeEnqueueQuoteViewPurge(em, scope)
    return quoteViewJson(
      { viewId: outcome.viewId, secret: outcome.secret, pulseSeconds: QUOTE_VIEW_PULSE_SECONDS },
      201,
    )
  } catch (err) {
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, 'sales.quote_view_start_encryption_unavailable')
    if (unavailable) return unavailable
    logger.error('sales.quote_view.start_failed', { err })
    reportQuoteViewFailure(err, 'sales.quote_view_start_failed')
    return quoteViewJson(
      { error: translate('sales.quote_views.errors.startFailed', 'The visit could not be recorded.') },
      500,
    )
  }
}

export async function GET(req: Request, routeContext?: QuoteViewRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const query = quoteViewListQuerySchema.parse(buildQueryParams(new URL(req.url).searchParams))
    const container = await createRequestContainer()
    const ctx = await resolveQuoteViewStaffContext(req, quoteViewRouteAuth(routeContext), translate, container)

    if ('customerUserId' in query) {
      const accessQuery = quoteViewAccessQuerySchema.parse(query)
      await requireQuoteViewFeatures(ctx, ['sales.quote_views.manage', 'sales.quotes.view', 'sales.orders.view'])
      if (!ctx.selectedOrganizationId) {
        throw badRequest(translate('sales.quote_views.errors.organizationRequired', 'Select an organization first.'))
      }
      const where = {
        tenantId: ctx.tenantId,
        organizationId: ctx.selectedOrganizationId,
        customerUserId: accessQuery.customerUserId,
      }
      const decryptionScope = { tenantId: ctx.tenantId, organizationId: ctx.selectedOrganizationId }
      const [total, rows] = await Promise.all([
        ctx.em.count(SalesQuoteView, where),
        findWithDecryption(
          ctx.em,
          SalesQuoteView,
          where,
          {
            orderBy: { startedAt: 'desc' },
            limit: accessQuery.pageSize,
            offset: (accessQuery.page - 1) * accessQuery.pageSize,
          },
          decryptionScope,
        ),
      ])
      return NextResponse.json({
        items: rows.map((view) => ({ ...serializeQuoteViewItem(view), quoteId: view.quoteId, orderId: view.orderId ?? null })),
        total,
        page: accessQuery.page,
        pageSize: accessQuery.pageSize,
      })
    }

    const documentQuery = quoteViewDocumentQuerySchema.parse(query)
    await requireQuoteViewFeatures(ctx, [quoteViewDocumentFeature(documentQuery.documentKind, 'view')])
    const document = await loadQuoteViewScopedDocument(ctx, documentQuery.documentKind, documentQuery.documentId)
    const scope = { tenantId: document.tenantId, organizationId: document.organizationId }
    const where = quoteViewDocumentVisitsWhere(document, documentQuery.documentKind)
    const [settings, summary, rows, capabilities] = await Promise.all([
      loadQuoteCustomerSettings(ctx.em, scope),
      loadQuoteViewSummary(ctx.em, {
        ...scope,
        documentKind: documentQuery.documentKind,
        documentId: document.id,
      }),
      findWithDecryption(
        ctx.em,
        SalesQuoteView,
        where,
        {
          orderBy: { startedAt: 'desc' },
          limit: documentQuery.pageSize,
          offset: (documentQuery.page - 1) * documentQuery.pageSize,
        },
        scope,
      ),
      resolveQuoteViewDocumentCapabilities(ctx, documentQuery.documentKind, document),
    ])
    await maybeEnqueueQuoteViewPurge(ctx.em, scope)
    return NextResponse.json({
      trackingMode: settings.trackingMode,
      summary,
      capabilities,
      items: rows.map(serializeQuoteViewItem),
      total: summary.visitCount,
      page: documentQuery.page,
      pageSize: documentQuery.pageSize,
    })
  } catch (err) {
    return quoteViewStaffErrorResponse(err, translate, 'sales.quote_views_list')
  }
}

export async function DELETE(req: Request, routeContext?: QuoteViewRouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const query = quoteViewEraseQuerySchema.parse(buildQueryParams(new URL(req.url).searchParams))
    const container = await createRequestContainer()
    const ctx = await resolveQuoteViewStaffContext(req, quoteViewRouteAuth(routeContext), translate, container)
    const document = await loadQuoteViewScopedDocument(ctx, query.documentKind, query.documentId)
    await requireQuoteViewFeatures(ctx, quoteViewEraseFeatures(query.documentKind), document.organizationId)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId: ctx.tenantId, organizationId: document.organizationId, userId: ctx.auth.sub },
      input: {
        resourceKind: query.documentKind === 'order' ? 'sales.order' : 'sales.quote',
        resourceId: document.id,
        operation: 'update',
        mutationPayload: { quoteViews: 'erase' },
      },
    })
    if (!guardResult.ok) return guardResult.response

    const deletedVisits = await ctx.em.transactional((txEm) =>
      txEm.nativeDelete(SalesQuoteView, quoteViewDocumentVisitsWhere(document, query.documentKind)),
    )

    await writeQuoteViewAudit(ctx, {
      commandId: 'sales.quote_views.erase',
      actionLabelKey: 'sales.audit.quoteViews.erase',
      actionLabelFallback: 'Erased customer quote views',
      document,
      documentKind: query.documentKind,
      context: { documentKind: query.documentKind, documentId: document.id, deletedVisits },
    })
    try {
      await guardResult.runAfterSuccess()
    } catch (callbackError) {
      logger.warn('sales.quote_views.erase.after_success_failed', { err: callbackError })
      reportQuoteViewFailure(callbackError, 'sales.quote_views_erase_after_success_failed')
    }
    return NextResponse.json({ deletedVisits })
  } catch (err) {
    return quoteViewStaffErrorResponse(err, translate, 'sales.quote_views_erase')
  }
}

const errorSchema = z.object({ error: z.string() })

const startResponseSchema = z.object({
  viewId: z.string().uuid(),
  secret: z.string(),
  pulseSeconds: z.number().int(),
})

const viewItemSchema = z.object({
  id: z.string().uuid(),
  channel: z.enum(['public_link', 'portal']),
  startedAt: z.string(),
  lastPulseAt: z.string(),
  activeSeconds: z.number().int(),
  tabSeconds: z.number().int(),
  maxScrollPercent: z.number().int(),
  printedAt: z.string().nullable(),
  viewerLabel: z.string().nullable(),
})

const quoteViewListQueryDocSchema = z.object({
  documentKind: quoteViewDocumentKindSchema
    .optional()
    .describe('Document form: the kind of document whose visits are listed. Send together with documentId; omit when customerUserId is sent.'),
  documentId: z
    .string()
    .uuid()
    .optional()
    .describe('Document form: the quote or order id. Send together with documentKind; omit when customerUserId is sent.'),
  customerUserId: z
    .string()
    .uuid()
    .optional()
    .describe(
      'Access-request form (GDPR Art. 15): the portal user whose visits in the selected organization are listed. Send instead of documentKind and documentId.',
    ),
  page: z.coerce.number().int().min(1).optional().describe('Page number, starting at 1. Defaults to 1.'),
  pageSize: z.coerce.number().int().min(1).max(100).optional().describe('Items per page, 1 to 100. Defaults to 20.'),
})

const listResponseSchema = z.object({
  trackingMode: z.enum(['off', 'notice', 'consent']).optional(),
  summary: z
    .object({
      visitCount: z.number().int(),
      firstViewedAt: z.string().nullable(),
      lastViewedAt: z.string().nullable(),
      totalActiveSeconds: z.number().int(),
      totalTabSeconds: z.number().int(),
      maxScrollPercent: z.number().int(),
      printedCount: z.number().int(),
      viewingNow: z.boolean(),
      objectionCount: z.number().int(),
    })
    .optional(),
  capabilities: z
    .object({
      canErase: z
        .boolean()
        .describe('Whether the caller may erase the visits of this document (DELETE /api/sales/quote-views), checked in the document organization.'),
      canAllowAgain: z
        .boolean()
        .describe('Whether the caller may delete the stored objections of this quote (DELETE /api/sales/quote-views/objections). Always false for orders.'),
    })
    .optional()
    .describe('Document form only.'),
  items: z.array(
    viewItemSchema.extend({
      quoteId: z.string().uuid().optional(),
      orderId: z.string().uuid().nullable().optional(),
    }),
  ),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Quote view tracking',
  methods: {
    POST: {
      summary: 'Start a public-link quote visit',
      description:
        'Anonymous. Records one visit when the organization enabled view tracking and the visitor is a human. Answers 204 when nothing is recorded.',
      requestBody: { contentType: 'application/json', schema: quoteViewStartSchema },
      responses: [
        { status: 201, description: 'Visit recorded', schema: startResponseSchema },
        { status: 204, description: 'Nothing recorded' },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 403, description: 'Cross-site request', schema: errorSchema },
        { status: 404, description: 'Unknown token', schema: errorSchema },
        { status: 413, description: 'Payload too large', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 500, description: 'The visit could not be recorded', schema: errorSchema },
        { status: 503, description: 'Rate limiter unavailable', schema: errorSchema },
      ],
    },
    GET: {
      summary: 'List quote visits for a document or a portal user',
      description:
        'Document form: documentKind + documentId (requires sales.quotes.view or sales.orders.view); also returns the caller capabilities for the erase and allow-again actions. Access-request form: customerUserId (requires sales.quote_views.manage, sales.quotes.view and sales.orders.view; omits aggregates).',
      query: quoteViewListQueryDocSchema,
      responses: [{ status: 200, description: 'Visits', schema: listResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Document not found', schema: errorSchema },
        { status: 500, description: 'The request could not be completed', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Erase all visits of a document',
      description: 'Requires sales.quote_views.manage plus sales.quotes.manage or sales.orders.manage in the document organization. Not undoable.',
      query: quoteViewEraseQuerySchema,
      responses: [{ status: 200, description: 'Visits erased', schema: z.object({ deletedVisits: z.number().int() }) }],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Document not found', schema: errorSchema },
        { status: 500, description: 'The request could not be completed', schema: errorSchema },
      ],
    },
  },
}
