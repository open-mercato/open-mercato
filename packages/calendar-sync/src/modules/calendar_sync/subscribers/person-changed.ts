import type { CustomerPersonEmailMatcher } from '@open-mercato/core/modules/customers/lib/personEmailMatcher'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { SubscriberContext } from '@open-mercato/events'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CalendarEventLink } from '../data/entities'
import { attendeeLookupCandidates } from '../lib/content-hash'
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

export default async function handle(
  payload: PersonEventPayload,
  ctx: SubscriberContext,
): Promise<void> {
  if (ctx.eventName !== 'customers.person.created' && ctx.eventName !== 'customers.person.updated') {
    return
  }
  if (payload.syncOrigin === 'calendar_sync') return

  const personId = payload.entityId ?? payload.personId ?? payload.id
  const tenantId = ctx.tenantId ?? payload.tenantId
  const organizationId = ctx.organizationId ?? payload.organizationId
  if (!personId || !tenantId || !organizationId) return

  let email = payload.primaryEmail?.trim().toLowerCase() ?? null
  if (!email) {
    const matcher = tryResolve<CustomerPersonEmailMatcher>(ctx, 'customerPersonEmailMatcher')
    if (!matcher) return
    const emails = await matcher.getPrimaryEmails([personId], { tenantId, organizationId })
    email = emails.get(personId) ?? null
  }
  if (!email) return

  const hashes = attendeeLookupCandidates(email)
  const em = (ctx.resolve('em') as EntityManager).fork()
  const conn = typeof em.getConnection === 'function' ? em.getConnection() : null
  if (!conn || typeof conn.execute !== 'function') return

  const rows = (await conn.execute(
    `select l.id, l.ical_uid, l.instance_key, l.placement, l.is_primary, l.managed_person_ids
     from calendar_sync_event_links l
     inner join calendar_sync_connections c
       on c.id = l.connection_id
      and c.tenant_id = l.tenant_id
      and c.organization_id = l.organization_id
      and c.deleted_at is null
     where l.tenant_id = ?
       and l.organization_id = ?
       and l.deleted_at is null
       and l.is_private = false
       and l.placement <> 'skipped'
       and l.state not in ('unlinked', 'deleting', 'demoting')
       and (l.placement <> 'external' or (c.share_event_details = true and c.status <> 'paused'))
       and l.attendee_email_hashes && ARRAY[${hashes.map(() => '?').join(',')}]::text[]
     limit 200`,
    [tenantId, organizationId, ...hashes],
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
        icalUid: row.ical_uid,
        instanceKey: row.instance_key ?? '',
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
        icalUid: row.ical_uid,
        instanceKey: row.instance_key ?? '',
        entityId: personId,
        trigger: 'person_created',
      })
    }
  }

  logger.debug('Processed person-changed calendar link lookup', { personId, matchedLinks: queuedKeys.size })
  void CalendarEventLink
}
