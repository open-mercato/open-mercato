/**
 * #11537 against a real PostgreSQL: a statement carries at most 65,535 bind parameters, so
 * `$in` / `$nin` over 70,000 ids has to run through both engines as one array parameter.
 * Covers the count and page queries, the `$or` path, and a text column.
 *
 * Gated like empty-in-filter.pg.test.ts (OM_QUERY_INDEX_PG_URL / OM_COUNT_CAP_PG_URL).
 */
import { Kysely, PostgresDialect, sql } from 'kysely'
import { HybridQueryEngine } from '../lib/engine'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL
const maybe = PG_URL ? describe : describe.skip

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ENTITY = 'capcheck:om_largein_order'
const ROWS = 70_000

const idFor = (index: number) => `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`
const ids = Array.from({ length: ROWS }, (_, index) => idFor(index + 1))

maybe('large $in/$nin filters against PostgreSQL (#11537)', () => {
  jest.setTimeout(120_000)
  let db: Kysely<any>
  const originalCountCap = process.env.OM_LIST_COUNT_CAP

  beforeAll(async () => {
    process.env.OM_LIST_COUNT_CAP = '0'
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require('pg')
    db = new Kysely<any>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: PG_URL }) }) })
    await sql`create table if not exists custom_entities (
      id serial primary key,
      entity_id text not null,
      is_active boolean not null default true
    )`.execute(db)
    // HybridQueryEngine's base-table path left-joins `entity_indexes` unconditionally.
    await sql`create table if not exists entity_indexes (
      id uuid primary key default gen_random_uuid(),
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      doc jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      deleted_at timestamptz
    )`.execute(db)
    await sql`drop table if exists om_largein_orders`.execute(db)
    await sql`create table om_largein_orders (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz,
      status text not null
    )`.execute(db)
    await sql`insert into om_largein_orders (id, tenant_id, organization_id, status)
      select ('44444444-4444-4444-8444-' || lpad(n::text, 12, '0'))::uuid, ${TENANT}::uuid, ${ORG}::uuid, 'status-' || n
      from generate_series(1, 70001) as n`.execute(db)
  })

  afterAll(async () => {
    if (originalCountCap === undefined) delete process.env.OM_LIST_COUNT_CAP
    else process.env.OM_LIST_COUNT_CAP = originalCountCap
    await sql`drop table if exists om_largein_orders`.execute(db)
    await sql`drop table if exists entity_indexes`.execute(db)
    await sql`drop table if exists custom_entities`.execute(db)
    await db.destroy()
  })

  const basic = () => new BasicQueryEngine({} as any, () => db as any)
  const engines = [
    ['BasicQueryEngine', basic],
    ['HybridQueryEngine', () => new HybridQueryEngine({ getKysely: () => db } as any, basic())],
  ] as const
  const baseOpts = {
    tenantId: TENANT,
    organizationId: ORG,
    fields: ['id'],
    page: { page: 1, pageSize: 20 },
  }

  describe.each(engines)('%s', (_name, makeEngine) => {
    test('$in returns a page and the full total', async () => {
      const result = await makeEngine().query(ENTITY, { ...baseOpts, filters: { id: { $in: ids } } })
      expect(result.items).toHaveLength(20)
      expect(result.total).toBe(ROWS)
    })

    test('$nin excludes every listed id', async () => {
      const result = await makeEngine().query(ENTITY, { ...baseOpts, filters: { id: { $nin: ids } } })
      expect(result.items.map((row: any) => row.id)).toEqual([idFor(ROWS + 1)])
      expect(result.total).toBe(1)
    })

    test('$in inside an $or group', async () => {
      const result = await makeEngine().query(ENTITY, {
        ...baseOpts,
        filters: { $or: [{ id: { $in: ids } }, { status: { $eq: 'status-70001' } }] },
      })
      expect(result.total).toBe(ROWS + 1)
    })

    test('$in on a text column', async () => {
      const result = await makeEngine().query(ENTITY, {
        ...baseOpts,
        filters: { status: { $in: ids.map((_, index) => `status-${index + 1}`) } },
      })
      expect(result.total).toBe(ROWS)
    })
  })
})
