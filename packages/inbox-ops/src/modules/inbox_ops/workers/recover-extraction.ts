import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { InboxEmail, InboxProposal, InboxProposalAction } from '../data/entities'
import { dispatchExtraction } from '../lib/extractionDispatch'

export const metadata: WorkerMeta = {
  queue: 'inbox-ops-recover-extraction',
  id: 'inbox_ops:recover-extraction',
  concurrency: 1,
}

export default async function handle(
  _job: QueuedJob<unknown>,
  ctx: JobContext & { resolve: <T>(name: string) => T },
) {
  const em = ctx.resolve<EntityManager>('em').fork()
  const now = Date.now()
  const due = {
    deletedAt: null,
    isActive: true,
    $and: [
      {
        $or: [
          { attachmentsStatus: null },
          { attachmentsStatus: 'completed' as const },
        ],
      },
      {
        $or: [
          { status: 'received' as const, updatedAt: { $lt: new Date(now - 5 * 60_000) } },
          { status: 'processing' as const, updatedAt: { $lt: new Date(now - 30 * 60_000) } },
        ],
      },
    ],
  }
  // The system schedule discovers IDs only. Lock and recheck each job in its
  // own tenant before reading content or publishing another delivery.
  const jobs = await findWithDecryption<InboxEmail>(em, InboxEmail, due, {
    fields: ['id', 'tenantId', 'organizationId'], orderBy: { updatedAt: 'asc' }, limit: 100,
  })
  for (const { id, tenantId, organizationId } of jobs) {
    try {
      const scope = { tenantId, organizationId }
      const pending = await em.fork().transactional(async (tx) => {
        const email = await findOneWithDecryption<InboxEmail>(tx, InboxEmail, { ...due, ...scope, id },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
        if (!email) return null
        const proposal = await findOneWithDecryption(tx, InboxProposal,
          { ...scope, inboxEmailId: id, isActive: true, deletedAt: null }, { fields: ['id'] }, scope)
        email.updatedAt = new Date()
        const metadata = { ...email.metadata }
        delete metadata.extractionOwner
        const attempts = typeof metadata.extractionRetries === 'number' ? metadata.extractionRetries : 0
        if (!proposal && attempts >= 3) {
          email.status = 'failed'
          email.processingError = 'Extraction retry limit reached'
          email.metadata = metadata
          return null
        }
        email.metadata = { ...metadata, extractionRetries: proposal ? 0 : attempts + 1 }
        email.status = proposal ? 'needs_review' : 'received'
        return proposal ? null : email
      })
      if (pending) await dispatchExtraction(pending)
    } catch (error) {
      reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.extraction_recovery_failed' })
    }
  }

  const expired = {
    status: 'processing' as const, updatedAt: { $lt: new Date(now - 30 * 60_000) }, deletedAt: null,
    actionType: { $nin: ['create_order', 'create_quote'] as const },
  }
  const stale = await findWithDecryption(em, InboxProposalAction, expired, {
    fields: ['id', 'tenantId', 'organizationId'], orderBy: { updatedAt: 'asc' }, limit: 100,
  })
  for (const { id, tenantId, organizationId } of stale) {
    try {
      const scope = { tenantId, organizationId }
      // Isolate each recovery attempt so a failed transaction cannot affect the next action.
      await em.fork().transactional(async (tx) => {
        const action = await findOneWithDecryption(tx, InboxProposalAction, { id, ...scope, ...expired },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
        if (!action || action.metadata?.externalReservation) return
        action.status = 'failed'
        action.executionError = 'Review interrupted execution before retrying'
        action.updatedAt = new Date()
      })
    } catch (error) {
      reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.action_recovery_failed' })
    }
  }
}
