/**
 * End-to-end proof for #11788 against a real PostgreSQL: a list sorted by a column
 * of a to-one joined table orders by the joined value, reads only joined rows of
 * the caller's tenant, and returns every base row once.
 *
 * Gated on OM_COUNT_CAP_PG_URL (a throwaway database — the suite creates and
 * drops its own tables). Example:
 *   docker run --rm -d -p 54329:5432 -e POSTGRES_PASSWORD=t postgres:16
 *   OM_COUNT_CAP_PG_URL=postgres://postgres:t@localhost:54329/postgres yarn jest joined-sort.pg
 */
import { Kysely, PostgresDialect, sql } from 'kysely'
import { BasicQueryEngine } from '../engine'
import { SortDir, type QueryJoinEdge } from '../types'

const PG_URL = process.env.OM_COUNT_CAP_PG_URL
const maybe = PG_URL ? describe : describe.skip

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '11111111-1111-4111-8111-222222222222'
const ORG = '22222222-2222-4222-8222-222222222222'
const ENTITY = 'capcheck:om_joinsort_order'
const ORDER_ALPHA = '33333333-3333-4333-8333-000000000001'
const ORDER_BETA = '33333333-3333-4333-8333-000000000002'
const ORDER_FOREIGN = '33333333-3333-4333-8333-000000000003'
const CUSTOMER_ALPHA = '44444444-4444-4444-8444-000000000001'
const CUSTOMER_BETA = '44444444-4444-4444-8444-000000000002'
const CUSTOMER_FOREIGN = '44444444-4444-4444-8444-000000000003'

const customerJoin: QueryJoinEdge = {
  alias: 'customer',
  table: 'om_joinsort_customers',
  from: { field: 'customer_id' },
  to: { field: 'id' },
  cardinality: 'one',
}

maybe('sort by a joined column against PostgreSQL', () => {
  jest.setTimeout(30_000)
  let db: Kysely<any>

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require('pg')
    db = new Kysely<any>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: PG_URL }) }) })
    await sql`drop table if exists om_joinsort_orders, om_joinsort_customers`.execute(db)
    await sql`create table om_joinsort_customers (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      display_name text not null
    )`.execute(db)
    await sql`create table om_joinsort_orders (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz,
      customer_id uuid
    )`.execute(db)
    await sql`insert into om_joinsort_customers (id, tenant_id, organization_id, display_name) values
      (${CUSTOMER_ALPHA}::uuid, ${TENANT}::uuid, ${ORG}::uuid, 'Alpha'),
      (${CUSTOMER_BETA}::uuid, ${TENANT}::uuid, ${ORG}::uuid, 'Beta'),
      (${CUSTOMER_FOREIGN}::uuid, ${OTHER_TENANT}::uuid, ${ORG}::uuid, 'Aardvark')`.execute(db)
    await sql`insert into om_joinsort_orders (id, tenant_id, organization_id, deleted_at, customer_id) values
      (${ORDER_BETA}::uuid, ${TENANT}::uuid, ${ORG}::uuid, null, ${CUSTOMER_BETA}::uuid),
      (${ORDER_FOREIGN}::uuid, ${TENANT}::uuid, ${ORG}::uuid, null, ${CUSTOMER_FOREIGN}::uuid),
      (${ORDER_ALPHA}::uuid, ${TENANT}::uuid, ${ORG}::uuid, null, ${CUSTOMER_ALPHA}::uuid)`.execute(db)
  })

  afterAll(async () => {
    await sql`drop table if exists om_joinsort_orders, om_joinsort_customers`.execute(db)
    await db.destroy()
  })

  const query = (dir: SortDir) => new BasicQueryEngine({} as any, () => db as any).query(ENTITY, {
    tenantId: TENANT,
    organizationId: ORG,
    fields: ['id'],
    joins: [customerJoin],
    sort: [{ field: 'customer.display_name', dir }],
    page: { page: 1, pageSize: 10 },
  })

  test('orders by the joined value; a customer of another tenant sorts as missing', async () => {
    const ascending = await query(SortDir.Asc)
    expect(ascending.items.map((row: any) => row.id)).toEqual([ORDER_ALPHA, ORDER_BETA, ORDER_FOREIGN])
    expect(ascending.total).toBe(3)

    const descending = await query(SortDir.Desc)
    expect(descending.items.map((row: any) => row.id)).toEqual([ORDER_FOREIGN, ORDER_BETA, ORDER_ALPHA])
  })
})
