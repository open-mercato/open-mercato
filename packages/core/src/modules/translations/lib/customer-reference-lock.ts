import { sql, type QueryExecutorProvider } from 'kysely'
import { entityReferenceLockKey } from '@open-mercato/shared/lib/entities/reference-lock'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

type TranslationReference = {
  entityType: string
  entityId: string
  tenantId: string | null
  organizationId: string | null
}

export async function lockTranslationCustomerReference(transaction: QueryExecutorProvider, input: TranslationReference): Promise<void> {
  const profileTable = input.entityType === 'customers:customer_person_profile' ? 'customer_people'
    : input.entityType === 'customers:customer_company_profile' ? 'customer_companies' : null
  if (input.entityType !== 'customers:customer_entity' && !profileTable) return
  const reject = () => new CrudHttpError(409, { code: 'customer_reference_changed' })
  if (!input.tenantId || !input.organizationId) throw reject()
  async function resolveCustomerId(): Promise<string | undefined> {
    if (!profileTable) return input.entityId
    const result = await sql<{ entity_id: string }>`select entity_id from ${sql.table(profileTable)}
      where id = ${input.entityId} and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}`.execute(transaction)
    return result.rows[0]?.entity_id
  }
  const recordId = await resolveCustomerId()
  if (!recordId) throw reject()
  const key = entityReferenceLockKey({ entityId: 'customers:customer_entity', recordId, tenantId: input.tenantId, organizationId: input.organizationId })
  await sql`select pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`.execute(transaction)
  const live = await sql`select 1 from customer_entities where id = ${recordId}
    and tenant_id = ${input.tenantId} and organization_id = ${input.organizationId}
    and deleted_at is null`.execute(transaction)
  if (!live.rows.length || await resolveCustomerId() !== recordId) throw reject()
}
