import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely, type RawBuilder } from 'kysely'

export const QUOTE_VIEW_ERASURE_BATCH_SIZE = 1000
export const QUOTE_VIEW_ERASURE_MAX_BATCHES = 1000

export type CustomerQuoteViewErasureInput = {
  tenantId: string
  customerEntityId: string
  personProfileId?: string | null
}

function customerMatch(alias: 'q' | 'o', input: CustomerQuoteViewErasureInput) {
  const entityMatch = sql`${sql.ref(`${alias}.customer_entity_id`)} = ${input.customerEntityId}::uuid`
  if (!input.personProfileId) return entityMatch
  return sql`(${entityMatch} or ${sql.ref(`${alias}.customer_contact_id`)} = ${input.personProfileId}::uuid)`
}

function buildVisitDeleteBatchStatement(
  tenantId: string,
  preludeCtes: RawBuilder<unknown>[],
  matchedVisitIds: RawBuilder<unknown>,
  batchSize: number,
): RawBuilder<{ count: number }> {
  const ctes = [
    ...preludeCtes,
    sql`batch as materialized (
      select matched.id from (${matchedVisitIds}) as matched
      order by matched.id
      limit ${batchSize}::int
    )`,
    sql`deleted as (
      delete from sales_quote_views as target
      where target.tenant_id = ${tenantId}::uuid
        and target.id in (select id from batch)
      returning 1
    )`,
  ]
  return sql<{ count: number }>`
    with ${sql.join(ctes)}
    select count(*)::int as count from deleted
  `
}

export function buildCustomerDocumentQuoteViewErasureBatchStatement(
  input: CustomerQuoteViewErasureInput,
  batchSize: number = QUOTE_VIEW_ERASURE_BATCH_SIZE,
): RawBuilder<{ count: number }> {
  const customerDocuments = sql`customer_documents as (
    select 'quote'::text as kind, q.organization_id, q.id from sales_quotes as q
    where q.tenant_id = ${input.tenantId}::uuid
      and ${customerMatch('q', input)}
    union all
    select 'order'::text as kind, o.organization_id, o.id from sales_orders as o
    where o.tenant_id = ${input.tenantId}::uuid
      and ${customerMatch('o', input)}
  )`
  const matchedVisitIds = sql`
    select v.id from customer_documents as doc
    join sales_quote_views as v
      on v.tenant_id = ${input.tenantId}::uuid
      and v.organization_id = doc.organization_id
      and v.quote_id = doc.id
    union
    select v.id from customer_documents as doc
    join sales_quote_views as v
      on v.tenant_id = ${input.tenantId}::uuid
      and v.organization_id = doc.organization_id
      and v.order_id is not null
      and v.order_id = doc.id
    where doc.kind = 'order'
  `
  return buildVisitDeleteBatchStatement(input.tenantId, [customerDocuments], matchedVisitIds, batchSize)
}

export function buildViewerPersonQuoteViewErasureBatchStatement(
  input: CustomerQuoteViewErasureInput,
  batchSize: number = QUOTE_VIEW_ERASURE_BATCH_SIZE,
): RawBuilder<{ count: number }> {
  const matchedVisitIds = sql`
    select v.id from sales_quote_views as v
    where v.tenant_id = ${input.tenantId}::uuid
      and v.viewer_person_entity_id = ${input.customerEntityId}::uuid
  `
  return buildVisitDeleteBatchStatement(input.tenantId, [], matchedVisitIds, batchSize)
}

async function runErasureBatches(
  db: Kysely<Record<string, never>>,
  buildStatement: () => RawBuilder<{ count: number }>,
  batchSize: number,
): Promise<number> {
  let total = 0
  for (let batch = 0; batch < QUOTE_VIEW_ERASURE_MAX_BATCHES; batch += 1) {
    const result = await buildStatement().execute(db)
    const count = Number(result.rows[0]?.count ?? 0)
    total += count
    if (count < batchSize) break
  }
  return total
}

export async function eraseQuoteViewsForCustomer(
  em: EntityManager,
  input: CustomerQuoteViewErasureInput,
  options: { batchSize?: number } = {},
): Promise<number> {
  const batchSize = options.batchSize ?? QUOTE_VIEW_ERASURE_BATCH_SIZE
  const db: Kysely<Record<string, never>> = em.getKysely<Record<string, never>>()
  const documentVisits = await runErasureBatches(
    db,
    () => buildCustomerDocumentQuoteViewErasureBatchStatement(input, batchSize),
    batchSize,
  )
  const viewerVisits = await runErasureBatches(
    db,
    () => buildViewerPersonQuoteViewErasureBatchStatement(input, batchSize),
    batchSize,
  )
  return documentVisits + viewerVisits
}
