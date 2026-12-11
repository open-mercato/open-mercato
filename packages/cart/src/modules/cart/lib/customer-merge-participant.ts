import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'

const PARTICIPANT_ID = 'cart.customer'

export async function previewCartCustomerReferences(input: EntityMergeParticipantInput) {
  const rows = await input.em.execute<Array<{ sourceCount: string; survivorCount: string; overlapCount: string }>>(
    `select count(*) filter (where customer_id = ? or customer_ids @> ?::jsonb) as "sourceCount",
     count(*) filter (where customer_id = ? or customer_ids @> ?::jsonb) as "survivorCount",
     count(*) filter (where (customer_id = ? or customer_ids @> ?::jsonb) and (customer_id = ? or customer_ids @> ?::jsonb)) as "overlapCount"
     from carts where tenant_id = ? and organization_id = ?`,
    [input.sourceId, JSON.stringify([input.sourceId]), input.survivorId, JSON.stringify([input.survivorId]), input.sourceId, JSON.stringify([input.sourceId]), input.survivorId, JSON.stringify([input.survivorId]), input.tenantId, input.organizationId],
  )
  return { participantId: PARTICIPANT_ID, label: 'cart.customerMerge.participantLabel', sourceCount: Number(rows[0]?.sourceCount ?? 0), survivorCount: Number(rows[0]?.survivorCount ?? 0), overlapCount: Number(rows[0]?.overlapCount ?? 0) }
}

export async function mergeCartCustomerReferences(input: EntityMergeParticipantInput) {
  const rows = await input.em.execute<Array<{ id: string }>>(
    `update carts set customer_id = case when customer_id = ? then ? else customer_id end,
     customer_ids = case when customer_ids is null then null else
       (select coalesce(jsonb_agg(mapped.id order by mapped.first_position), '[]'::jsonb) from
         (select case when entry.id = ? then ? else entry.id end as id, min(entry.position) as first_position
          from jsonb_array_elements_text(customer_ids) with ordinality as entry(id, position)
          group by case when entry.id = ? then ? else entry.id end) as mapped) end,
     updated_at = clock_timestamp()
     where tenant_id = ? and organization_id = ? and (customer_id = ? or customer_ids @> ?::jsonb) returning id`,
    [input.sourceId, input.survivorId, input.sourceId, input.survivorId, input.sourceId, input.survivorId, input.tenantId, input.organizationId, input.sourceId, JSON.stringify([input.sourceId])],
  )
  return { moved: rows.length, deduplicated: 0 }
}

export function registerCartCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({ id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['cart.carts.view'], preview: previewCartCustomerReferences, merge: mergeCartCustomerReferences })
}
