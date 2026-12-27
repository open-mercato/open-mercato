import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool } from 'pg'
import { mergeSalesCustomerDocuments, previewSalesCustomerDocuments } from '../customer-merge-participant'

const databaseUrl = process.env.OM_CUSTOMERS_LINKS_PG_URL ?? process.env.OM_CUSTOMERS_HIERARCHY_PG_URL
const postgres = databaseUrl ? describe : describe.skip

function toPositionalSql(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

postgres('sales customer merge participant on PostgreSQL', () => {
  const schema = `sales_customer_merge_${randomUUID().replace(/-/g, '')}`
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const otherOrganizationId = randomUUID()
  let pool: Pool
  let em: EntityManager

  async function insertDocument(table: 'sales_orders' | 'sales_quotes', customerEntityId: string | null, customerContactId: string | null, organization = organizationId): Promise<string> {
    const id = randomUUID()
    await pool.query(
      `insert into ${table} (id, tenant_id, organization_id, customer_entity_id, customer_contact_id) values ($1, $2, $3, $4, $5)`,
      [id, tenantId, organization, customerEntityId, customerContactId],
    )
    return id
  }

  async function readDocument(table: 'sales_orders' | 'sales_quotes', id: string) {
    const { rows } = await pool.query<{ entity: string | null; contact: string | null }>(
      `select customer_entity_id as entity, customer_contact_id as contact from ${table} where id = $1`,
      [id],
    )
    return rows[0]
  }

  function mergeInput(ids: { sourceId: string; survivorId: string; sourceProfileId: string; survivorProfileId: string }) {
    return {
      em,
      tenantId,
      organizationId,
      entityId: 'customers:customer_entity',
      sourceId: ids.sourceId,
      survivorId: ids.survivorId,
      relatedRecords: [{ entityId: 'customers:customer_person_profile', sourceId: ids.sourceProfileId, survivorId: ids.survivorProfileId }],
    }
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema ${schema}`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    for (const table of ['sales_orders', 'sales_quotes']) {
      await pool.query(`create table ${table} (
        id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
        customer_entity_id uuid null, customer_contact_id uuid null,
        updated_at timestamptz null, deleted_at timestamptz null, approval_requirement jsonb null
      )`)
    }
    em = {
      execute: async (sql: string, params: unknown[]) => (await pool.query(toPositionalSql(sql), params)).rows,
    } as unknown as EntityManager
  })

  afterAll(async () => {
    await pool?.query(`drop schema if exists ${schema} cascade`)
    await pool?.end()
  })

  it('moves documents by customer entity and by contact person profile', async () => {
    const ids = { sourceId: randomUUID(), survivorId: randomUUID(), sourceProfileId: randomUUID(), survivorProfileId: randomUUID() }
    const companyId = randomUUID()
    const ownOrder = await insertDocument('sales_orders', ids.sourceId, null)
    const contactQuote = await insertDocument('sales_quotes', companyId, ids.sourceProfileId)
    const otherOrgQuote = await insertDocument('sales_quotes', ids.sourceId, ids.sourceProfileId, otherOrganizationId)

    const preview = await previewSalesCustomerDocuments(mergeInput(ids))
    expect(preview).toMatchObject({ sourceCount: 2, survivorCount: 0, overlapCount: 0 })

    const result = await mergeSalesCustomerDocuments(mergeInput(ids))

    expect(result).toEqual({ moved: 2, deduplicated: 0 })
    expect(await readDocument('sales_orders', ownOrder)).toEqual({ entity: ids.survivorId, contact: null })
    expect(await readDocument('sales_quotes', contactQuote)).toEqual({ entity: companyId, contact: ids.survivorProfileId })
    expect(await readDocument('sales_quotes', otherOrgQuote)).toEqual({ entity: ids.sourceId, contact: ids.sourceProfileId })
  })

  it('leaves soft-deleted documents untouched, matching the preview count', async () => {
    const sourceId = randomUUID()
    const survivorId = randomUUID()
    const live = await insertDocument('sales_orders', sourceId, null)
    const deleted = await insertDocument('sales_orders', sourceId, null)
    await pool.query('update sales_orders set deleted_at = now() where id = $1', [deleted])
    const input = { em, tenantId, organizationId, entityId: 'customers:customer_entity', sourceId, survivorId }

    expect((await previewSalesCustomerDocuments(input)).sourceCount).toBe(1)
    expect(await mergeSalesCustomerDocuments(input)).toEqual({ moved: 1, deduplicated: 0 })
    expect(await readDocument('sales_orders', live)).toEqual({ entity: survivorId, contact: null })
    expect(await readDocument('sales_orders', deleted)).toEqual({ entity: sourceId, contact: null })
  })

  it('still moves contacts stored as customer entity ids when no person profile pair is given', async () => {
    const sourceId = randomUUID()
    const survivorId = randomUUID()
    const legacyQuote = await insertDocument('sales_quotes', null, sourceId)

    const result = await mergeSalesCustomerDocuments({ em, tenantId, organizationId, entityId: 'customers:customer_entity', sourceId, survivorId })

    expect(result.moved).toBe(1)
    expect(await readDocument('sales_quotes', legacyQuote)).toEqual({ entity: null, contact: survivorId })
  })

  it('keeps the quote approval requirement on the surviving customer', async () => {
    const sourceId = randomUUID()
    const survivorId = randomUUID()
    const otherId = randomUUID()
    const setRequirement = (id: string, value: object) =>
      pool.query('update sales_quotes set approval_requirement = $1 where id = $2', [JSON.stringify(value), id])
    const readRequirement = async (id: string) =>
      (await pool.query('select approval_requirement as value from sales_quotes where id = $1', [id])).rows[0].value
    const own = await insertDocument('sales_quotes', sourceId, null)
    const foreign = await insertDocument('sales_quotes', sourceId, null, otherOrganizationId)
    await setRequirement(own, { approvalCustomerId: sourceId, buyerCustomerEntityId: otherId, approvalId: 'approval' })
    await setRequirement(foreign, { approvalCustomerId: sourceId })

    await mergeSalesCustomerDocuments({ em, tenantId, organizationId, entityId: 'customers:customer_entity', sourceId, survivorId })

    expect(await readRequirement(own)).toEqual({ approvalCustomerId: survivorId, buyerCustomerEntityId: otherId, approvalId: 'approval' })
    expect(await readRequirement(foreign)).toEqual({ approvalCustomerId: sourceId })
  })
})
