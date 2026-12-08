import type { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { withAdvisoryXactLock, AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { SalesQuoteViewChannel } from '../data/entities'
import { emitSalesEvent } from '../events'
import type { QuoteViewerClass } from './quoteViewClassifier'
import { maybeEnqueueQuoteViewPurge } from './quoteViewRetention'
import { quoteViewJson, quoteViewNoContent } from './quoteViewRoutes'
import {
  loadQuoteCustomerSettings,
  quoteViewLockKey,
  QUOTE_VIEW_LOCK_WAIT_MS,
  QUOTE_VIEW_PULSE_SECONDS,
  startQuoteVisit,
} from './quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-views' })

export type QuoteVisitStartBody = {
  activeSeconds: number
  tabSeconds: number
  maxScrollPercent: number
  consent?: true
  printed?: true
}

export type QuoteVisitStartParams = {
  em: EntityManager
  quote: { id: string; tenantId: string; organizationId: string; sentAt?: Date | null }
  viewerClass: QuoteViewerClass
  body: QuoteVisitStartBody
  channel: SalesQuoteViewChannel
  customerUserId?: string | null
  viewerLabel?: string | null
  viewerPersonEntityId?: string | null
}

function reportStartFailure(error: unknown, code: string): void {
  getTelemetryRuntime()?.reportError(error, { module: 'sales', code })
}

/**
 * The gate, write and post-commit steps shared by the public and portal start routes.
 * The caller resolves and authorizes the quote and classifies the visitor first.
 */
export async function recordQuoteVisitStart(params: QuoteVisitStartParams): Promise<NextResponse> {
  const { em, quote, viewerClass, body, channel } = params
  const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }
  const settings = await loadQuoteCustomerSettings(em, scope)

  const skip =
    viewerClass !== 'human' ||
    settings.trackingMode === 'off' ||
    (settings.trackingMode === 'consent' && body.consent !== true) ||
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
          channel,
          recordingMode: settings.trackingMode === 'consent' ? 'consent' : 'notice',
          counters: {
            activeSeconds: body.activeSeconds,
            tabSeconds: body.tabSeconds,
            maxScrollPercent: body.maxScrollPercent,
          },
          printed: body.printed === true,
          customerUserId: params.customerUserId ?? null,
          viewerLabel: params.viewerLabel ?? null,
          viewerPersonEntityId: params.viewerPersonEntityId ?? null,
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
        channel,
        isFirstView: outcome.isFirstView,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
      },
      { tenantId: quote.tenantId, organizationId: quote.organizationId },
    )
  } catch (emitError) {
    logger.warn('sales.quote_view.viewed_emit_failed', { err: emitError, quoteId: quote.id })
    reportStartFailure(emitError, 'sales.quote_view_viewed_emit_failed')
  }
  await maybeEnqueueQuoteViewPurge(em, scope)
  return quoteViewJson(
    { viewId: outcome.viewId, secret: outcome.secret, pulseSeconds: QUOTE_VIEW_PULSE_SECONDS },
    201,
  )
}
