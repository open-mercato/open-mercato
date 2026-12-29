import { limitInboxGeneration } from '../../../mutation'
import { LockMode } from '@mikro-orm/core'
import { dispatchExtraction } from '../../../../lib/extractionDispatch'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { EntityManager } from '@mikro-orm/postgresql'
import { InboxDiscrepancy, InboxEmail, InboxProposal, InboxProposalAction } from '../../../../data/entities'
import { inboxEmailIdParamsSchema } from '../../../../data/validators'
import { emitInboxOpsEvent } from '../../../../events'
import {
  resolveRequestContext,
  extractPathSegment,
  UnauthorizedError,
} from '../../../routeHelpers'
import { resolveErrorTranslate } from '../../../../lib/errorTranslate'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  reenqueueInboundAttachmentIngest,
  reportInboundAttachmentError,
  type InboundAttachmentEmailRef,
} from '../../../../lib/inboundAttachments'
import {
  clearInboundAttachmentFirstFailure,
  isLiveInboxEmail,
  planInboundAttachmentReprocess,
  resetFinalizedInboundAttachmentIngest,
} from '../../../../lib/inboundAttachmentReprocess'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'

const logger = createLogger('inbox_ops').child({ component: 'email-reprocess' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

class ReprocessConflictError extends Error {}

class AttachmentIngestResetMissedError extends Error {}

type Translate = Awaited<ReturnType<typeof resolveErrorTranslate>>

function notFound(translate: Translate): NextResponse {
  return NextResponse.json({ error: translate('inbox_ops.errors.emailNotFound', 'Email not found') }, { status: 404 })
}

/**
 * Re-enqueues the ingest after the route's own writes; answers like the route: 409 when the email
 * completed or was deleted concurrently, 500 when the enqueue failed (the email is then stranded and
 * recovered by the catch-up, a further retry or the sweep).
 */
async function reenqueueIngestForRetry(
  em: EntityManager,
  ref: InboundAttachmentEmailRef,
  translate: Translate,
  body: { ok: true; retiredProposalCount: number; retiredActionCount: number },
): Promise<NextResponse> {
  const requeued = await reenqueueInboundAttachmentIngest({ em, email: ref })
  if (requeued.kind === 'not_reserved') {
    return NextResponse.json({
      error: translate('inbox_ops.errors.attachmentIngestNotRetryable', 'The attachments of this email can no longer be retried.'),
    }, { status: 409 })
  }
  if (requeued.kind === 'enqueue_failed') {
    logger.error('Failed to re-enqueue an inbound attachment ingest on manual retry', { emailId: ref.id })
    reportInboundAttachmentError(requeued.error, 'inbox_ops.attachment_requeue_failed', {
      emailId: ref.id,
      tenantId: ref.tenantId,
      step: 'reprocess',
    })
    return NextResponse.json({
      error: translate('inbox_ops.errors.attachmentIngestEnqueueFailed', 'Could not queue the attachments of this email. Try again.'),
    }, { status: 500 })
  }
  return NextResponse.json(body)
}

type RequestContext = Awaited<ReturnType<typeof resolveRequestContext>>

type ReprocessOutcome = 'not_found' | 'live_lease' | 'requeue_ingest' | 'already_queued' | 'retry_failed_parts' | 'dispatch'

async function reprocessEmail(ctx: RequestContext, id: string, translate: Translate): Promise<NextResponse> {
  const state: {
    email: InboxEmail | null
    retiredCounts: { retiredProposalCount: number; retiredActionCount: number }
    outcome: ReprocessOutcome
  } = {
    email: null,
    retiredCounts: { retiredProposalCount: 0, retiredActionCount: 0 },
    outcome: 'dispatch',
  }

  try {
    await withAtomicFlush(ctx.em, [async () => {
      const email = await findOneWithDecryption(
        ctx.em,
        InboxEmail,
        {
          id,
          ...ctx.scope,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        ctx.scope,
      )
      state.email = email
      if (!email) {
        state.outcome = 'not_found'
        return
      }

      const attachmentPlan = await planInboundAttachmentReprocess(ctx.em, email)
      if (attachmentPlan === 'live_lease') {
        state.outcome = 'live_lease'
        return
      }
      if (attachmentPlan === 'requeue_ingest') {
        state.outcome = 'requeue_ingest'
        return
      }

      if (email.status === 'processing' || (attachmentPlan === 'retry_failed_parts' && email.status === 'received')) {
        state.outcome = 'already_queued'
        return
      }

      if (attachmentPlan === 'retry_failed_parts') {
        const ref = { id: email.id, tenantId: email.tenantId, organizationId: email.organizationId }
        if (!(await resetFinalizedInboundAttachmentIngest(ctx.em, ref, new Date()))) {
          throw new AttachmentIngestResetMissedError()
        }
        state.retiredCounts = await retireActiveProposalsForEmail(ctx.em, email.id, ctx.userId, ctx.scope)
        state.outcome = 'retry_failed_parts'
        return
      }

      // A dispatch retry must never retire another set of proposals.
      if (email.status !== 'received') {
        state.retiredCounts = await retireActiveProposalsForEmail(ctx.em, id, ctx.userId, ctx.scope)
        email.status = 'received'
        email.processingError = null
        if (email.metadata) delete email.metadata.extractionRetries
      }
      state.outcome = 'dispatch'
    }], { transaction: true, label: 'inbox_ops.email.reprocess' })
  } catch (resetError) {
    if (!(resetError instanceof AttachmentIngestResetMissedError)) throw resetError
    const ref = { id, tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    if (!(await isLiveInboxEmail(ctx.em, ref))) return notFound(translate)
    return NextResponse.json({
      error: translate('inbox_ops.errors.reprocessAlreadyRequested', 'This email was already reset for reprocessing.'),
    }, { status: 409 })
  }

  const { email, outcome, retiredCounts } = state
  if (outcome === 'not_found' || !email) {
    return notFound(translate)
  }

  const lockedEmail: InboxEmail = email
  const ref = { id: lockedEmail.id, tenantId: lockedEmail.tenantId, organizationId: lockedEmail.organizationId }

  if (outcome === 'live_lease') {
    return NextResponse.json({
      error: translate('inbox_ops.errors.attachmentIngestInProgress', 'The attachments of this email are being processed. Try again later.'),
    }, { status: 409 })
  }

  if (outcome === 'requeue_ingest') {
    if (!(await clearInboundAttachmentFirstFailure(ctx.em, ref))) {
      return notFound(translate)
    }
    return reenqueueIngestForRetry(ctx.em, ref, translate, { ok: true, retiredProposalCount: 0, retiredActionCount: 0 })
  }

  if (outcome === 'already_queued') {
    return NextResponse.json({
      error: translate('inbox_ops.errors.alreadyQueued', 'Email is already queued for processing'),
    }, { status: 409 })
  }

  if (outcome === 'retry_failed_parts') {
    try {
      await emitInboxOpsEvent('inbox_ops.email.reprocessed', {
        emailId: lockedEmail.id,
        tenantId: lockedEmail.tenantId,
        organizationId: lockedEmail.organizationId,
      }, organizationEventScope(lockedEmail))
    } catch (eventError) {
      logger.error('Failed to emit events', { err: eventError })
    }
    return reenqueueIngestForRetry(ctx.em, ref, translate, { ok: true, ...retiredCounts })
  }

  if (!(await dispatchExtraction(lockedEmail))) {
    return NextResponse.json({
      error: translate('inbox_ops.errors.extractionDispatchUnavailable', 'Extraction dispatch unavailable. Retry the queued email.'),
    }, { status: 503 })
  }

  try {
    await emitInboxOpsEvent('inbox_ops.email.reprocessed', {
      emailId: lockedEmail.id,
      tenantId: lockedEmail.tenantId,
      organizationId: lockedEmail.organizationId,
    }, organizationEventScope(lockedEmail))
  } catch (eventError) {
    logger.error('Failed to emit events', { err: eventError })
  }

  return NextResponse.json({ ok: true, ...retiredCounts })
}

export async function POST(req: Request) {
  try {
    const url = new URL(req.url)
    const id = extractPathSegment(url, 'emails')

    if (!id) {
      return NextResponse.json({ error: 'Missing email ID' }, { status: 400 })
    }

    const ctx = await resolveRequestContext(req)
    const translate = await resolveErrorTranslate()
    if (!inboxEmailIdParamsSchema.safeParse({ id }).success) {
      return notFound(translate)
    }

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId,
      },
      input: {
        resourceKind: 'inbox_ops:inbox_email',
        resourceId: id,
        operation: 'update',
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const limited = await limitInboxGeneration(ctx)
    if (limited) return limited
    const response = await reprocessEmail(ctx, id, translate)
    if (response.ok) {
      await guardResult.runAfterSuccess()
    }
    return response
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (err instanceof ReprocessConflictError) {
      const translate = await resolveErrorTranslate()
      return NextResponse.json({
        error: translate('inbox_ops.errors.actionsAlreadyExecuted', err.message),
      }, { status: 409 })
    }
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)

    logger.error('Reprocess failed', { err })
    const translate = await resolveErrorTranslate()
    return NextResponse.json({
      error: translate('inbox_ops.errors.reprocessFailed', 'Failed to reprocess email'),
    }, { status: 500 })
  }
}

async function retireActiveProposalsForEmail(
  em: EntityManager,
  emailId: string,
  userId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<{ retiredProposalCount: number; retiredActionCount: number }> {
  const proposals = await findWithDecryption(
    em,
    InboxProposal,
    {
      ...scope,
      inboxEmailId: emailId,
      isActive: true,
      deletedAt: null,
    },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } },
    scope,
  )

  if (proposals.length === 0) {
    return { retiredProposalCount: 0, retiredActionCount: 0 }
  }

  const proposalIds = proposals.map((proposal) => proposal.id)
  const actions = await findWithDecryption(
    em,
    InboxProposalAction,
    {
      ...scope,
      proposalId: { $in: proposalIds },
      deletedAt: null,
    },
    undefined,
    scope,
  )

  // A failed execution may already have committed its ERP command.
  if (actions.some((action) => action.createdEntityId || !['pending', 'rejected'].includes(action.status))) {
    throw new ReprocessConflictError('Cannot reprocess after actions were already executed. Open the latest proposal instead.')
  }

  // Resolve every read before mutating: a query issued between a scalar
  // mutation and the flush can silently reset the Unit of Work (SPEC-018
  // Problem 1). withAtomicFlush flushes once at the end, so ordering is ours.
  const discrepancies = await findWithDecryption(
    em,
    InboxDiscrepancy,
    {
      ...scope,
      proposalId: { $in: proposalIds },
      resolved: false,
      deletedAt: null,
    },
    undefined,
    scope,
  )

  const now = new Date()
  const supersededAt = now.toISOString()
  for (const proposal of proposals) {
    const previousMetadata = proposal.metadata && typeof proposal.metadata === 'object'
      ? proposal.metadata
      : {}
    proposal.isActive = false
    proposal.status = proposal.status === 'accepted' ? proposal.status : 'rejected'
    proposal.reviewedAt = now
    proposal.reviewedByUserId = userId
    proposal.metadata = {
      ...previousMetadata,
      supersededAt,
      supersededByUserId: userId,
      supersededReason: 'email_reprocessed',
    }
  }

  let retiredActionCount = 0
  for (const action of actions) {
    if (action.status !== 'pending') {
      continue
    }
    action.status = 'rejected'
    action.executedAt = now
    action.executedByUserId = userId
    action.executionError = action.executionError || 'Superseded by email reprocess'
    retiredActionCount += 1
  }

  for (const discrepancy of discrepancies) {
    discrepancy.resolved = true
  }

  return {
    retiredProposalCount: proposals.length,
    retiredActionCount,
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Reprocess email',
  methods: {
    POST: {
      summary: 'Re-trigger LLM extraction on a failed or low-confidence email',
      description: 'For an email whose attachments are pending, or processing with an expired lease, re-enqueues the attachment ingest without retiring proposals or emitting events. For an email whose attachment ingest finished with parts failed for an operator-fixable reason (ingest_timeout, quota_exceeded, partition_unavailable), resets those parts and lets the ingest worker emit inbox_ops.email.received once they are processed.',
      responses: [
        { status: 200, description: 'Email queued for reprocessing' },
        { status: 404, description: 'Email not found' },
        { status: 409, description: 'Email is already processing, its attachments are being processed, or proposal cannot be superseded safely' },
        { status: 500, description: 'The attachment ingest could not be queued' },
        { status: 503, description: 'Queued for recovery after a failed dispatch' },
      ],
    },
  },
}
