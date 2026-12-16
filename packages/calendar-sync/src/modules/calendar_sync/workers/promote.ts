import { resolvePersonLinks } from '../lib/person-links'
import { executeInteractionUpdateWithWatermark } from '../lib/apply-normalized-event'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CalendarEventLink,
  CalendarExternalEvent,
} from '../data/entities'
import { arraysEqualSorted } from '../lib/content-hash'
import { promoteExternalEvent } from '../lib/promote'
import { CALENDAR_SYNC_QUEUES, type PromoteJobPayload } from '../lib/queues'
import { createRuntimeApplyDeps, type ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:promote' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.promote,
  id: 'calendar_sync:promote',
  concurrency: 4,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<PromoteJobPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  if (!payload?.tenantId || !payload?.organizationId || !payload?.meetingKey) {
    logger.warn('Skipping malformed promote job')
    return
  }

  const sepIdx = payload.meetingKey.lastIndexOf(':')
  const icalUid = sepIdx >= 0 ? payload.meetingKey.slice(0, sepIdx) : payload.meetingKey
  const instanceKey = sepIdx >= 0 ? payload.meetingKey.slice(sepIdx + 1) : ''

  const em = (ctx.resolve('em') as EntityManager).fork()
  const applyDeps = createRuntimeApplyDeps(ctx, em)

  const links = await em.find(
    CalendarEventLink,
    {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      icalUid,
      instanceKey,
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting', 'demoting'] },
    },
    { populate: ['connection'] },
  )
  if (links.length === 0) return

  // If already placed as interaction, link any newly-matched person into linkedEntities
  const existingPrimary = links.find((l) => l.placement === 'interaction' && l.isPrimary && l.interactionId)
  if (existingPrimary?.interactionId) {
    if (existingPrimary.state === 'promoting') return
    if (payload.entityId) {
      const row = await applyDeps.interactions.findById({
        interactionId: existingPrimary.interactionId,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })
      if (row && !row.deletedAt) {
        const linked = Array.isArray(row.linkedEntities) ? [...row.linkedEntities] : []
        const exists =
          row.entityId === payload.entityId ||
          linked.some((e) => e.type === 'person' && e.id === payload.entityId)
        if (!exists) {
          linked.push(...await resolvePersonLinks(applyDeps.interactions, payload.tenantId, payload.organizationId, [payload.entityId]))
          await executeInteractionUpdateWithWatermark(applyDeps, {
            connection: existingPrimary.connection, interactionId: existingPrimary.interactionId,
            expectedRow: row, updatePatch: { linkedEntities: linked },
          })
        }
      }
    }
    return
  }

  // Pick eligible non-private external link that is not suppressed
  const candidate = links.find(
    (l) =>
      l.placement === 'external' &&
      !l.isPrivate &&
      l.connection.status !== 'paused' &&
      !(l.autoPromoteSuppressedAt && arraysEqualSorted(l.autoPromoteSuppressedHashes, l.attendeeEmailHashes)),
  )
  if (!candidate) return

  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  const ext = await findOneWithDecryption(em, CalendarExternalEvent, {
    ...scope,
    link: candidate.id,
    deletedAt: null,
  }, undefined, scope)
  if (!ext || ext.kind === 'focus_time' || ext.kind === 'out_of_office' || ext.isPrivate) {
    return
  }

  // Re-match attendee emails
  const personIds: string[] = []
  if (payload.entityId) personIds.push(payload.entityId)
  if (applyDeps.personMatcher && Array.isArray(ext.attendees)) {
    const emails = [
      ...new Set(
        ext.attendees
          .filter((a) => !a.isResource && a.email)
          .map((a) => a.email.trim().toLowerCase()),
      ),
    ]
    if (emails.length > 0) {
      const matched = await applyDeps.personMatcher.matchPeopleByEmails({
        emails,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })
      if (matched instanceof Map) {
        for (const id of matched.values()) personIds.push(id)
      } else if (Array.isArray(matched)) {
        for (const m of matched) personIds.push(m.personId)
      } else if (matched && typeof matched === 'object') {
        for (const id of Object.values(matched)) personIds.push(id)
      }
    }
  }

  const uniquePersonIds = [...new Set(personIds)]
  if (uniquePersonIds.length === 0) return

  await promoteExternalEvent(applyDeps, {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
    externalEvent: ext,
    link: candidate,
    connection: candidate.connection,
    personIds: uniquePersonIds,
    trigger: payload.trigger ?? 'match',
  })
}
