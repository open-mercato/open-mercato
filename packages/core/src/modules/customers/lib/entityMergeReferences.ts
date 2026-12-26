import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityMergeScope } from '@open-mercato/shared/lib/entities/merge-participants'
import type { CustomerMergeKind } from './entityMergeRecords'
import type { DealMergeMovedRecords, MovedRecord } from './dealMergeEffects'
import { deleteEmailThreadSummariesForEntity } from './emailThreadSummaryStore'

type MergeReferencesInput = EntityMergeScope & {
  em: EntityManager
  kind: CustomerMergeKind
  sourceId: string
  survivorId: string
  survivorLabel: string
  primaryAddressId: string | null
}

type LinkTable = {
  table: string
  column: string
  keys: string[]
  softDelete?: boolean
  updatedAt?: boolean
  nonNullKey?: string
}

async function moveScopedLinks(input: MergeReferencesInput, table: LinkTable): Promise<void> {
  const { em, sourceId, survivorId, tenantId, organizationId } = input
  const liveSource = table.softDelete ? ' and source.deleted_at is null' : ''
  const liveTarget = table.softDelete ? ' and target.deleted_at is null' : ''
  const equalKeys = table.keys.map((key) => `source.${key} is not distinct from target.${key}`).join(' and ')
  const predicate = `${table.nonNullKey ? `source.${table.nonNullKey} is not null and ` : ''}source.${table.column} = ? and source.tenant_id = ? and source.organization_id = ?${liveSource}
    and exists (select 1 from ${table.table} target where target.${table.column} = ?
      and target.tenant_id = source.tenant_id and target.organization_id = source.organization_id${liveTarget} and ${equalKeys})`
  await em.execute(table.softDelete
    ? `update ${table.table} source set deleted_at = now()${table.updatedAt ? ', updated_at = now()' : ''} where ${predicate}`
    : `delete from ${table.table} source where ${predicate}`,
  [sourceId, tenantId, organizationId, survivorId])
  await em.execute(`update ${table.table} set ${table.column} = ?${table.updatedAt ? ', updated_at = now()' : ''}
    where ${table.column} = ? and tenant_id = ? and organization_id = ?`, [survivorId, sourceId, tenantId, organizationId])
}

export function rewriteCustomerMergeChips(
  input: unknown, kind: CustomerMergeKind, sourceId: string, survivorId: string, label: string,
): Array<{ type: string; id: string; label: string }> | null {
  if (!Array.isArray(input)) return null
  const result: Array<{ type: string; id: string; label: string }> = []
  const seen = new Set<string>()
  for (const candidate of input) {
    if (!candidate || typeof candidate !== 'object') continue
    const entry = candidate as Record<string, unknown>
    if (typeof entry.type !== 'string' || typeof entry.id !== 'string' || typeof entry.label !== 'string') continue
    const replace = entry.type === kind && entry.id.toLowerCase() === sourceId.toLowerCase()
    const chip = { type: entry.type, id: replace ? survivorId : entry.id, label: replace ? label : entry.label }
    const key = `${chip.type}:${chip.id.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(chip)
  }
  return result
}

export async function mergeCustomerReferences(input: MergeReferencesInput): Promise<{
  moved: DealMergeMovedRecords
  changedAddresses: string[]
  changedDeals: string[]
  changedPeople: string[]
  droppedEmailSummaries: number
}> {
  const { em, sourceId, survivorId, tenantId, organizationId, kind } = input
  const scope = [tenantId, organizationId]
  const moved: DealMergeMovedRecords = { activities: [], comments: [], interactions: [] }
  for (const [table, group] of [['customer_activities', 'activities'], ['customer_comments', 'comments']] as const) {
    const rows = await em.execute<Array<{ id: string; deal_id: string | null }>>(
      `update ${table} set entity_id = ?, updated_at = now() where entity_id = ? and tenant_id = ? and organization_id = ? returning id, deal_id`,
      [survivorId, sourceId, ...scope])
    moved[group] = rows.map((row) => ({ id: row.id, payload: { entityId: survivorId, dealId: row.deal_id } }))
  }
  const originalInteractions = await em.execute<Array<{ id: string }>>('select id from customer_interactions where entity_id = ? and tenant_id = ? and organization_id = ?', [sourceId, ...scope])
  await moveScopedLinks(input, {
    nonNullKey: 'external_message_id', table: 'customer_interactions', column: 'entity_id', keys: ['external_message_id'], softDelete: true, updatedAt: true,
  })
  const interactionRows = await em.execute<Array<{
    id: string; entity_id: string; deal_id: string | null; interaction_type: string; status: string; source: string | null;
  }>>(`select id, entity_id, deal_id, interaction_type, status, source from customer_interactions
    where entity_id = ? and tenant_id = ? and organization_id = ? and deleted_at is null`, [survivorId, ...scope])
  moved.interactions = interactionRows.filter((row) => originalInteractions.some((original) => original.id === row.id)).map((row) => ({ id: row.id, payload: {
    entityId: row.entity_id, dealId: row.deal_id, interactionType: row.interaction_type, status: row.status, source: row.source,
  } }))
  const chipRows = await em.execute<Array<{ id: string; linked_entities: unknown; entity_id: string; deal_id: string | null; deleted_at: Date | null }>>(
    `select id, linked_entities, entity_id, deal_id, deleted_at from customer_interactions
     where tenant_id = ? and organization_id = ? and exists (
       select 1 from jsonb_array_elements(case when jsonb_typeof(linked_entities) = 'array' then linked_entities else '[]'::jsonb end) chip
       where chip->>'type' = ? and lower(chip->>'id') = lower(?))`, [...scope, kind, sourceId])
  const rewrites = chipRows.map((row) => ({ id: row.id,
    linked_entities: rewriteCustomerMergeChips(row.linked_entities, kind, sourceId, survivorId, input.survivorLabel),
  }))
  if (rewrites.length) await em.execute(
    `update customer_interactions target set linked_entities = rows.linked_entities, updated_at = now()
     from jsonb_to_recordset(?::jsonb) rows(id uuid, linked_entities jsonb)
     where target.id = rows.id and target.tenant_id = ? and target.organization_id = ?`, [JSON.stringify(rewrites), ...scope])
  const touched = new Map<string, MovedRecord>(moved.interactions.map((record) => [record.id, record]))
  for (const row of chipRows) if (!row.deleted_at && !touched.has(row.id)) {
    touched.set(row.id, { id: row.id, payload: { entityId: row.entity_id, dealId: row.deal_id } })
  }
  moved.interactions = [...touched.values()]
  const addressRows = await em.execute<Array<{ id: string }>>(
    `update customer_addresses set entity_id = ?, is_primary = coalesce(id = ?::uuid, false), updated_at = now()
     where entity_id in (?, ?) and tenant_id = ? and organization_id = ? returning id`,
    [survivorId, input.primaryAddressId, survivorId, sourceId, ...scope])
  const sharedTables: LinkTable[] = [
    { table: 'customer_todo_links', column: 'entity_id', keys: ['todo_id', 'todo_source'] },
    { table: 'customer_tag_assignments', column: 'entity_id', keys: ['tag_id'] },
    { table: 'customer_label_assignments', column: 'entity_id', keys: ['label_id'] },
    { table: 'customer_entity_roles', column: 'entity_id', keys: ['entity_type', 'role_type'], softDelete: true, updatedAt: true },
    { table: 'customer_person_company_links', column: kind === 'person' ? 'person_entity_id' : 'company_entity_id',
      keys: [kind === 'person' ? 'company_entity_id' : 'person_entity_id'], softDelete: true, updatedAt: true },
    { table: 'customer_person_company_roles', column: kind === 'person' ? 'person_entity_id' : 'company_entity_id',
      keys: [kind === 'person' ? 'company_entity_id' : 'person_entity_id', 'role_value'] },
  ]
  if (kind === 'person') sharedTables.push({ table: 'customer_email_conversation_shares', column: 'person_entity_id',
    keys: ['owner_user_id'], softDelete: true, updatedAt: true })
  for (const table of sharedTables) await moveScopedLinks(input, table)
  const dealTable = kind === 'person' ? 'customer_deal_people' : 'customer_deal_companies'
  const dealColumn = kind === 'person' ? 'person_entity_id' : 'company_entity_id'
  const dealRows = await em.execute<Array<{ id: string }>>(
    `select distinct deal.id from customer_deals deal join ${dealTable} link on link.deal_id = deal.id
     where link.${dealColumn} in (?, ?) and deal.tenant_id = ? and deal.organization_id = ?`, [sourceId, survivorId, ...scope])
  if (kind === 'person') {
    await em.execute(`with primary_deals as (
      update customer_deal_people source set is_primary = false
      from customer_deals deal where source.deal_id = deal.id and source.person_entity_id = ?
      and source.is_primary and deal.tenant_id = ? and deal.organization_id = ?
      and exists (select 1 from customer_deal_people target where target.deal_id = source.deal_id and target.person_entity_id = ?)
      returning source.deal_id)
      update customer_deal_people target set is_primary = true from primary_deals
      where target.deal_id = primary_deals.deal_id and target.person_entity_id = ?`, [sourceId, ...scope, survivorId, survivorId])
  }
  await em.execute(`delete from ${dealTable} source using customer_deals deal
    where source.deal_id = deal.id and source.${dealColumn} = ? and deal.tenant_id = ? and deal.organization_id = ?
    and exists (select 1 from ${dealTable} target where target.deal_id = source.deal_id and target.${dealColumn} = ?)`,
  [sourceId, ...scope, survivorId])
  await em.execute(`update ${dealTable} link set ${dealColumn} = ? from customer_deals deal
    where link.deal_id = deal.id and link.${dealColumn} = ? and deal.tenant_id = ? and deal.organization_id = ?`,
  [survivorId, sourceId, ...scope])
  const people = kind === 'company' ? await em.execute<Array<{ id: string }>>(
    `update customer_people set company_entity_id = ?, updated_at = now()
     where company_entity_id = ? and tenant_id = ? and organization_id = ? returning id`, [survivorId, sourceId, ...scope]) : []
  let droppedEmailSummaries = 0
  for (const entityId of [sourceId, survivorId]) {
    droppedEmailSummaries += await deleteEmailThreadSummariesForEntity(em, { tenantId, organizationId, entityId })
  }
  return { moved, droppedEmailSummaries, changedAddresses: addressRows.map((row) => row.id), changedDeals: dealRows.map((row) => row.id), changedPeople: people.map((row) => row.id) }
}
