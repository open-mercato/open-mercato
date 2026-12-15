import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CalendarEventLink } from '../data/entities'
import { hashAttendeeEmail } from '../lib/content-hash'
import { enqueuePromote } from '../lib/queues'

const logger = createLogger('calendar_sync').child({ component: 'subscriber:person-changed' })

export const metadata = {
  event: 'customers.person.*',
  persistent: true,
  id: 'calendar_sync:person-changed',
}

type PersonEventPayload = {
  id?: string
  entityId?: string
  personId?: string
  tenantId?: string
  organizationId?: string
  primaryEmail?: string | null
  syncOrigin?: string | null
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }) => T
  event?: string
}

export default async function handle(
  payload: PersonEventPayload,
  ctx: SubscriberContext,
): Promise<void> {
  if (ctx.event && ctx.event !== 'customers.person.created' && ctx.event !== 'customers.person.updated') {
    return
  }
  if (payload.syncOrigin === 'calendar_sync') return

  const personId = payload.entityId ?? payload.personId ?? payload.id
  const tenantId = payload.tenantId
  const organizationId = payload.organizationId
  if (!personId || !tenantId || !organizationId) return

  let email = payload.primaryEmail?.trim().toLowerCase() ?? null
  if (!email) {
    try {
      const matcher = ctx.resolve<{
        getPrimaryEmails?: (input: {
          personIds: string[]
          tenantId: string
          organizationId: string
        }) => Promise<Map<string, string> | Record<string, string>>
      }>('customerPersonEmailMatcher', { allowUnregistered: true })
      if (matcher?.getPrimaryEmails) {
        const res = await matcher.getPrimaryEmails({
          personIds: [personId],
          tenantId,
          organizationId,
        })
        if (res instanceof Map) {
          email = res.get(personId)?.trim().toLowerCase() ?? null
        } else if (res && typeof res === 'object') {
          email = (res as Record<string, string>)[personId]?.trim().toLowerCase() ?? null
        }
      }
    } catch {
      // Optional service
    }
  }
  if (!email) return

  const emailHash = hashAttendeeEmail(email)
  const em = (ctx.resolve('em') as EntityManager).fork()
  const conn = typeof em.getConnection === 'function' ? em.getConnection() : null
  if (!conn || typeof conn.execute !== 'function') return

  const rows = (await conn.execute(
    `select id, ical_uid, instance_key, placement, is_primary, managed_person_ids
     from calendar_sync_event_links
     where tenant_id = ?
       and organization_id = ?
       and deleted_at is null
       and is_private = false
       and placement <> 'skipped'
       and state not in ('unlinked', 'deleting', 'demoting')
       and attendee_email_hashes @> ARRAY[?]::text[]
     limit 200`,
    [tenantId, organizationId, emailHash],
  )) as Array<{
    id: string
    ical_uid: string | null
    instance_key: string
    placement: string
    is_primary: boolean
    managed_person_ids: string[] | null
  }>

  const queuedKeys = new Set<string>()
  for (const row of rows) {
    if (!row.ical_uid) continue
    const meetingKey = `${row.ical_uid}:${row.instance_key ?? ''}`
    if (queuedKeys.has(meetingKey)) continue

    if (row.placement === 'external') {
      queuedKeys.add(meetingKey)
      await enqueuePromote({
        tenantId,
        organizationId,
        meetingKey,
        entityId: personId,
        trigger: 'person_created',
      })
    } else if (
      row.placement === 'interaction' &&
      row.is_primary &&
      !(Array.isArray(row.managed_person_ids) && row.managed_person_ids.includes(personId))
    ) {
      queuedKeys.add(meetingKey)
      await enqueuePromote({
        tenantId,
        organizationId,
        meetingKey,
        entityId: personId,
        trigger: 'person_created',
      })
    }
  }

  logger.debug('Processed person-changed calendar link lookup', { personId, matchedLinks: queuedKeys.size })
  void CalendarEventLink
}
