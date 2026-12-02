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

export function buildCustomerQuoteViewErasureBatchStatement(
  input: CustomerQuoteViewErasureInput,
  batchSize: number = QUOTE_VIEW_ERASURE_BATCH_SIZE,
): RawBuilder<{ count: number }> {
  return sql<{ count: number }>`
    with batch as materialized (
      select v.id from sales_quote_views as v
      where v.tenant_id = ${input.tenantId}::uuid
        and (
          v.viewer_person_entity_id = ${input.customerEntityId}::uuid
          or exists (
            select 1 from sales_quotes as q
            where q.id = v.quote_id
              and q.tenant_id = v.tenant_id
              and q.organization_id = v.organization_id
              and ${customerMatch('q', input)}
          )
          or exists (
            select 1 from sales_orders as o
            where (o.id = v.order_id or o.id = v.quote_id)
              and o.tenant_id = v.tenant_id
              and o.organization_id = v.organization_id
              and ${customerMatch('o', input)}
          )
        )
      order by v.id
      limit ${batchSize}::int
    ),
    deleted as (
      delete from sales_quote_views as d
      where d.tenant_id = ${input.tenantId}::uuid
        and d.id in (select id from batch)
      returning 1
    )
    select count(*)::int as count from deleted
  `
}

export async function eraseQuoteViewsForCustomer(
  em: EntityManager,
  input: CustomerQuoteViewErasureInput,
  options: { batchSize?: number } = {},
): Promise<number> {
  const batchSize = options.batchSize ?? QUOTE_VIEW_ERASURE_BATCH_SIZE
  const db: Kysely<Record<string, never>> = em.getKysely<Record<string, never>>()
  let total = 0
  for (let batch = 0; batch < QUOTE_VIEW_ERASURE_MAX_BATCHES; batch += 1) {
    const result = await buildCustomerQuoteViewErasureBatchStatement(input, batchSize).execute(db)
    const count = Number(result.rows[0]?.count ?? 0)
    total += count
    if (count < batchSize) break
  }
  return total
}
