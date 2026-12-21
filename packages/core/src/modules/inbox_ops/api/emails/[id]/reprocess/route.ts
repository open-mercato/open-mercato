<<<<<<< HEAD
=======
import { LockMode } from '@mikro-orm/core'
import { dispatchExtraction } from '../../../../lib/extractionDispatch'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
>>>>>>> e8e1e8a834 (fix(inbox_ops): preserve incoming orders and make proposal retries safe (#13568) (#13576))
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { EntityManager } from '@mikro-orm/postgresql'
import { InboxDiscrepancy, InboxEmail, InboxProposal, InboxProposalAction } from '../../../../data/entities'
import { emitInboxOpsEvent } from '../../../../events'
import {
  resolveRequestContext,
  extractPathSegment,
  UnauthorizedError,
} from '../../../routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'

const logger = createLogger('inbox_ops').child({ component: 'email-reprocess' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

class ReprocessConflictError extends Error {}

export async function POST(req: Request) {
  try {
    const url = new URL(req.url)
    const id = extractPathSegment(url, 'emails')

    if (!id) {
      return NextResponse.json({ error: 'Missing email ID' }, { status: 400 })
    }

    const ctx = await resolveRequestContext(req)

    let email!: InboxEmail | null
    let retiredCounts = { retiredProposalCount: 0, retiredActionCount: 0 }
    await withAtomicFlush(ctx.em, [async () => {
      email = await findOneWithDecryption(
        ctx.em, InboxEmail, { id, ...ctx.scope, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, ctx.scope,
      )
      if (!email) return
      if (email.status === 'processing') {
        throw new ReprocessConflictError('Email is already processing')
      }
      // A dispatch retry must never retire another set of proposals.
      if (email.status !== 'received') {
        retiredCounts = await retireActiveProposalsForEmail(ctx.em, id, ctx.userId, ctx.scope)
        email.status = 'received'
        email.processingError = null
      }
    }], { transaction: true })

    if (!email) return NextResponse.json({ error: 'Email not found' }, { status: 404 })
    if (!await dispatchExtraction(email)) {
      return NextResponse.json({ error: 'Extraction dispatch unavailable. Retry the queued email.' }, { status: 503 })
    }
    try {
      await emitInboxOpsEvent('inbox_ops.email.reprocessed', {
        emailId: email.id,
        tenantId: email.tenantId,
        organizationId: email.organizationId,
<<<<<<< HEAD
      })
      await emitInboxOpsEvent('inbox_ops.email.received', {
        emailId: email.id,
        tenantId: email.tenantId,
        organizationId: email.organizationId,
        forwardedByAddress: email.forwardedByAddress,
        subject: email.subject,
      }, {
        persistent: true,
        tenantId: email.tenantId,
        organizationId: email.organizationId,
      })
=======
      }, organizationEventScope(email))
>>>>>>> e8e1e8a834 (fix(inbox_ops): preserve incoming orders and make proposal retries safe (#13568) (#13576))
    } catch (eventError) {
      logger.error('Failed to emit events', { err: eventError })
    }

    return NextResponse.json({ ok: true, ...retiredCounts })
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (err instanceof ReprocessConflictError) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)

    logger.error('Reprocess failed', { err })
    return NextResponse.json({ error: 'Failed to reprocess email' }, { status: 500 })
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
      responses: [
        { status: 200, description: 'Email queued for reprocessing' },
        { status: 404, description: 'Email not found' },
        { status: 503, description: 'Queued for recovery after a failed dispatch' },
        { status: 409, description: 'Email is already processing or proposal cannot be superseded safely' },
      ],
    },
  },
}
