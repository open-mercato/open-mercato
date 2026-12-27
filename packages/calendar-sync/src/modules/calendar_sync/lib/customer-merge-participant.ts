import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'

const PARTICIPANT_ID = 'calendar_sync.event-links'

export async function previewCalendarEventLinks(input: EntityMergeParticipantInput) {
  const source = JSON.stringify([input.sourceId])
  const survivor = JSON.stringify([input.survivorId])
  const rows = await input.em.execute<Array<{ sourceCount: string; survivorCount: string; overlapCount: string }>>(
    `select count(*) filter (where managed_person_ids @> ?::jsonb) as "sourceCount",
     count(*) filter (where managed_person_ids @> ?::jsonb) as "survivorCount",
     count(*) filter (where managed_person_ids @> ?::jsonb and managed_person_ids @> ?::jsonb) as "overlapCount"
     from calendar_sync_event_links where tenant_id = ? and organization_id = ?`,
    [source, survivor, source, survivor, input.tenantId, input.organizationId],
  )
  return { participantId: PARTICIPANT_ID, label: 'calendar_sync.customerMerge.participantLabel', sourceCount: Number(rows[0]?.sourceCount ?? 0), survivorCount: Number(rows[0]?.survivorCount ?? 0), overlapCount: Number(rows[0]?.overlapCount ?? 0) }
}

export async function mergeCalendarEventLinks(input: EntityMergeParticipantInput) {
  const rows = await input.em.execute<Array<{ id: string }>>(
    `update calendar_sync_event_links set managed_person_ids =
       (select jsonb_agg(mapped.id order by mapped.first_position) from
         (select case when entry.id = ? then ? else entry.id end as id, min(entry.position) as first_position
          from jsonb_array_elements_text(managed_person_ids) with ordinality as entry(id, position)
          group by 1) as mapped),
     updated_at = clock_timestamp()
     where tenant_id = ? and organization_id = ? and managed_person_ids @> ?::jsonb returning id`,
    [input.sourceId, input.survivorId, input.tenantId, input.organizationId, JSON.stringify([input.sourceId])],
  )
  return { moved: rows.length, deduplicated: 0 }
}

export function registerCalendarSyncCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({ id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['calendar_sync.view'], preview: previewCalendarEventLinks, merge: mergeCalendarEventLinks })
}
