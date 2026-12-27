import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'

const PARTICIPANT_ID = 'sales.customer-documents'
const TABLES = ['sales_orders', 'sales_quotes'] as const
const PERSON_PROFILE_ENTITY_ID = 'customers:customer_person_profile'

function contactIds(input: EntityMergeParticipantInput) {
  const pairs: Array<[string, string]> = [[input.sourceId, input.survivorId]]
  for (const record of input.relatedRecords ?? []) {
    if (record.entityId === PERSON_PROFILE_ENTITY_ID) pairs.push([record.sourceId, record.survivorId])
  }
  const placeholders = pairs.map(() => '?').join(', ')
  return { source: pairs.map(([source]) => source), survivor: pairs.map(([, survivor]) => survivor), pairs, placeholders }
}

export async function previewSalesCustomerDocuments(input: EntityMergeParticipantInput) {
  const contacts = contactIds(input)
  const match = `customer_entity_id = ? or customer_contact_id in (${contacts.placeholders})`
  const sourceParams = [input.sourceId, ...contacts.source]
  const survivorParams = [input.survivorId, ...contacts.survivor]
  let sourceCount = 0
  let survivorCount = 0
  let overlapCount = 0
  for (const table of TABLES) {
    const rows = await input.em.execute<Array<{ sourceCount: string; survivorCount: string; overlapCount: string }>>(
      `select count(*) filter (where ${match}) as "sourceCount",
       count(*) filter (where ${match}) as "survivorCount",
       count(*) filter (where (${match}) and (${match})) as "overlapCount"
       from ${table} where tenant_id = ? and organization_id = ? and deleted_at is null`,
      [...sourceParams, ...survivorParams, ...sourceParams, ...survivorParams, input.tenantId, input.organizationId],
    )
    sourceCount += Number(rows[0]?.sourceCount ?? 0)
    survivorCount += Number(rows[0]?.survivorCount ?? 0)
    overlapCount += Number(rows[0]?.overlapCount ?? 0)
  }
  return { participantId: PARTICIPANT_ID, label: 'sales.customerMerge.participantLabel', sourceCount, survivorCount, overlapCount }
}

/**
 * Moves sales documents to the survivor. `customer_contact_id` holds the contact's person
 * profile id, so the person profile pair from `relatedRecords` is moved too.
 */
export async function mergeSalesCustomerDocuments(input: EntityMergeParticipantInput) {
  const contacts = contactIds(input)
  const contactCase = contacts.pairs.map(() => 'when customer_contact_id = ? then ?').join(' ')
  const contactParams = contacts.pairs.flat()
  let moved = 0
  for (const table of TABLES) {
    const rows = await input.em.execute<Array<{ id: string }>>(
      `update ${table} set customer_entity_id = case when customer_entity_id = ? then ? else customer_entity_id end,
       customer_contact_id = case ${contactCase} else customer_contact_id end,
       updated_at = clock_timestamp()
       where tenant_id = ? and organization_id = ? and deleted_at is null and (customer_entity_id = ? or customer_contact_id in (${contacts.placeholders})) returning id`,
      [input.sourceId, input.survivorId, ...contactParams, input.tenantId, input.organizationId, input.sourceId, ...contacts.source],
    )
    moved += rows.length
  }
  // The quote approval gate compares these ids with the quote and its approval, which move to the survivor too.
  for (const key of ['approvalCustomerId', 'buyerCustomerEntityId']) {
    await input.em.execute(
      `update sales_quotes set approval_requirement = jsonb_set(approval_requirement, array[?]::text[], to_jsonb(lower(?::text)))
       where tenant_id = ? and organization_id = ? and lower(approval_requirement->>?::text) = lower(?::text)`,
      [key, input.survivorId, input.tenantId, input.organizationId, key, input.sourceId],
    )
  }
  return { moved, deduplicated: 0 }
}

export function registerSalesCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({ id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['sales.orders.view', 'sales.quotes.view'], preview: previewSalesCustomerDocuments, merge: mergeSalesCustomerDocuments })
}
