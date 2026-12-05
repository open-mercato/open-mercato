/**
 * `metadata.onJobAbandoned` of the contacts import worker (spec § Import flow):
 * BullMQ gave up on a delivery after the stall limit, so the row's queue job
 * will never run again. Idempotent; every write is a compare-and-set that
 * closes the row's ProgressJob.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  abandonContactImportAtOnce,
  readContactImportLeaseState,
} from './contact-import-store'
import {
  closeContactImportProgressJob,
  loadContactImportJobSignal,
  type ContactImportProgressPort,
} from './contact-import-reconciliation'
import {
  contactsImportJobPayloadSchema,
  enqueueContactsImportRecheck,
  type ContactsImportJobPayload,
} from './contacts-import-queue'

export type ContactsImportAbandonedInfo = { jobId: string | null; reason: string }

export type ContactsImportAbandonedDeps = {
  em: EntityManager
  progressService?: ContactImportProgressPort | null
  enqueueRecheck?: (payload: ContactsImportJobPayload) => Promise<unknown>
  store?: {
    readContactImportLeaseState: typeof readContactImportLeaseState
    abandonContactImportAtOnce: typeof abandonContactImportAtOnce
  }
}

export type ContactsImportAbandonedOutcome =
  | 'ignored'
  | 'noop'
  | 'failed'
  | 'cancelled'
  | 'recheck_enqueued'
  | 'recheck_failed'

const envelopeSchema = z.object({ payload: contactsImportJobPayloadSchema })

const logger = createLogger('channel_ms365').child({ component: 'contacts-import-abandoned' })

async function resolveDefaultDeps(): Promise<ContactsImportAbandonedDeps> {
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const container = await createRequestContainer()
  return {
    em: container.resolve<EntityManager>('em').fork(),
    progressService: tryResolve<ContactImportProgressPort>(container, 'progressService') ?? null,
  }
}

/**
 * Rules: a cancel request (row or job) → `cancelled`; a queued row →
 * `failed`/`abandoned` at once; a running row refreshed less than 5 minutes
 * ago → one delayed re-check (a later delivery takes it over after 45 s
 * without keepalive); an older running row → `failed`/`abandoned`. An envelope
 * that does not carry `payload.{importId, scope}` is ignored.
 */
export async function handleContactsImportAbandoned(
  envelope: unknown,
  info: ContactsImportAbandonedInfo,
  deps?: ContactsImportAbandonedDeps,
): Promise<ContactsImportAbandonedOutcome> {
  const parsed = envelopeSchema.safeParse(envelope)
  if (!parsed.success) {
    logger.warn('Ignoring an abandoned contacts import job without a valid payload', { jobId: info.jobId })
    return 'ignored'
  }
  const payload = parsed.data.payload
  const resolved = deps ?? (await resolveDefaultDeps())
  const readState = resolved.store?.readContactImportLeaseState ?? readContactImportLeaseState
  const abandon = resolved.store?.abandonContactImportAtOnce ?? abandonContactImportAtOnce
  const scope = { tenantId: payload.scope.tenantId, organizationId: payload.scope.organizationId }

  const state = await readState(resolved.em, { ...scope, importId: payload.importId })
  if (!state || (state.status !== 'queued' && state.status !== 'running')) return 'noop'
  const job = await loadContactImportJobSignal(resolved.progressService, scope, state)
  const cancelRequested = Boolean(state.cancelRequestedAt || job?.cancelRequestedAt || job?.status === 'cancelled')

  if (state.status === 'running' && !cancelRequested && !state.dead) {
    try {
      await (resolved.enqueueRecheck ?? enqueueContactsImportRecheck)({ importId: payload.importId, scope: payload.scope })
      logger.info('Abandoned contacts import job left a live running row; one re-check scheduled', {
        importId: payload.importId,
        reason: info.reason,
      })
      return 'recheck_enqueued'
    } catch (error) {
      logger.error('Contacts import re-check could not be scheduled after abandonment', {
        err: error,
        importId: payload.importId,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_recheck_failed',
        attributes: { importId: payload.importId },
      })
      return 'recheck_failed'
    }
  }

  const abandoned = await abandon(resolved.em, {
    ...scope,
    importId: payload.importId,
    seenStatus: state.status,
    seenAttemptId: state.attemptId,
    jobCancelRequested: cancelRequested,
  })
  if (!abandoned) return 'noop'
  await closeContactImportProgressJob(resolved.progressService, scope, {
    importId: payload.importId,
    userId: state.userId,
    progressJobId: abandoned.progressJobId,
    status: abandoned.status,
  })
  logger.info('Abandoned contacts import job ended its row', {
    importId: payload.importId,
    status: abandoned.status,
    reason: info.reason,
  })
  return abandoned.status
}
