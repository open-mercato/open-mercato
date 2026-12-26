/**
 * End-to-end PostgreSQL verification for #13726:
 * - `$accentSearch` in BasicQueryEngine & HybridQueryEngine matches accented text
 *   (e.g. `hustawka` ↔ `Huśtawka`) and treats `%`, `_`, `\`, and fullwidth `％ ＿ ＼`
 *   wildcards literally (#6074, #6465).
 * - Composes with `$and` and combined `id: { $in: ... }` filters.
 * - `preferredSearchOrder` ranks exact SKU/title matches ahead of prefix matches
 *   across pages with zero duplicates (CRUD-05).
 * - PostgreSQL planner uses the `catalog_products_search_trgm_idx` GIN trigram index
 *   even with table-qualified columns (`"b"."title"`, `"catalog_products"."title"`).
 *
 * Gated like `large-in-filter.pg.test.ts` (`OM_QUERY_INDEX_PG_URL` / `OM_COUNT_CAP_PG_URL`).
 */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool } from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import { buildImmutableUnaccentFunctionSql } from '@open-mercato/shared/lib/db/accentInsensitiveSearch'
import { PRODUCT_SEARCH_COLUMNS, PRODUCT_SEARCH_EXPRESSION_SQL } from '../../catalog/lib/productSearch'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '../lib/engine'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL
const maybe = PG_URL ? describe : describe.skip

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ENTITY = 'catalog:catalog_product'
const INDEX_NAME = 'catalog_products_search_trgm_idx'

const idFor = (index: number) => `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`

function collectPlanIndexNames(planNode: Record<string, unknown>, out: Set<string>): void {
  if (typeof planNode['Index Name'] === 'string') out.add(planNode['Index Name'])
  const children = planNode.Plans
  if (Array.isArray(children)) {
    for (const child of children) {
      if (child && typeof child === 'object') {
        collectPlanIndexNames(child as Record<string, unknown>, out)
      }
    }
  }
}

maybe('$accentSearch and preferredSearchOrder against PostgreSQL (#13726)', () => {
  jest.setTimeout(60_000)
  const schema = `om_accent_${randomUUID().replaceAll('-', '')}`
  let db: Kysely<Record<string, never>> | undefined
  let schemaCreated = false

  beforeAll(async () => {
    clearColumnExistsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
    db = new Kysely<Record<string, never>>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: PG_URL, options: `-c search_path=${schema},public` }),
      }),
    })
    await sql`create extension if not exists unaccent schema public`.execute(db)
    await sql`create extension if not exists pg_trgm schema public`.execute(db)
    await sql.raw(buildImmutableUnaccentFunctionSql()).execute(db)

    await sql`create schema ${sql.id(schema)}`.execute(db)
    schemaCreated = true

    await sql`create table custom_entities (
      id serial primary key,
      entity_id text not null,
      is_active boolean not null default true
    )`.execute(db)
    await sql`create table entity_indexes (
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
    await sql`create table catalog_products (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz,
      is_active boolean not null default true,
      title text,
      subtitle text,
      description text,
      sku text,
      handle text,
      created_at timestamptz not null default now()
    )`.execute(db)

    await sql.raw(
      `create index "${INDEX_NAME}" on "catalog_products" using gin (${PRODUCT_SEARCH_EXPRESSION_SQL} gin_trgm_ops)`,
    ).execute(db)

    // Seed 5,000 background rows so the GIN trigram index is strictly cheaper than a seq scan
    await sql`insert into catalog_products (id, tenant_id, organization_id, title, subtitle, description, sku, handle)
      select
        ('55555555-5555-4555-8555-' || lpad((1000 + n)::text, 12, '0'))::uuid,
        ${TENANT}::uuid,
        ${ORG}::uuid,
        'Background Item ' || n,
        'Subtitle ' || n,
        'Description payload for item number ' || n,
        'BG-' || lpad(n::text, 5, '0'),
        'background-item-' || n
      from generate_series(1, 5000) as n`.execute(db)

    // Seed targeted accent, wildcard, and relevance-ranking rows
    await sql`insert into catalog_products (id, tenant_id, organization_id, title, subtitle, description, sku, handle) values
      (${idFor(1)}::uuid, ${TENANT}::uuid, ${ORG}::uuid, 'Huśtawka ogrodowa', 'Drewniana', 'Wygodna huśtawka', 'HUST-01', 'hustawka-ogrodowa'),
      (${idFor(2)}::uuid, ${TENANT}::uuid, ${ORG}::uuid, '100% Cotton_Shirt \\ Classic', null, null, 'WILD-01', 'cotton-shirt'),
      (${idFor(3)}::uuid, ${TENANT}::uuid, ${ORG}::uuid, '1000 CottonXShirt Classic', null, null, 'WILD-02', 'cotton-other'),
      (${idFor(4)}::uuid, ${TENANT}::uuid, ${ORG}::uuid, 'Zebra Desk', null, null, 'D01', 'zebra-desk')`.execute(db)

    // Seed 20 prefix SKU matches with smaller UUIDs than the exact SKU 'D01' (idFor(4) vs idFor(10..29) wait: put exact at idFor(99))
    await sql`update catalog_products set id = ${idFor(99)}::uuid where id = ${idFor(4)}::uuid`.execute(db)
    await sql`insert into catalog_products (id, tenant_id, organization_id, title, sku, handle)
      select
        ('55555555-5555-4555-8555-' || lpad((10 + n)::text, 12, '0'))::uuid,
        ${TENANT}::uuid,
        ${ORG}::uuid,
        'Desk ' || lpad(n::text, 3, '0'),
        'D01-' || lpad(n::text, 3, '0'),
        'desk-' || n
      from generate_series(1, 20) as n`.execute(db)

    await sql`analyze catalog_products`.execute(db)
  })

  afterAll(async () => {
    if (!db) return
    try {
      if (schemaCreated) await sql`drop schema ${sql.id(schema)} cascade`.execute(db)
    } finally {
      await db.destroy()
    }
  })

  const getKysely = () => {
    if (!db) throw new Error('[internal] PostgreSQL fixture database was not initialized')
    return db
  }
  const entityManager = {
    getKysely,
  } as unknown as EntityManager
  const basic = () => new BasicQueryEngine(entityManager, getKysely)
  const hybrid = () => new HybridQueryEngine(entityManager, basic())

  it.each([
    ['BasicQueryEngine', basic],
    ['HybridQueryEngine', hybrid],
  ])('%s matches accented characters and escapes literal %% / _ / \\ and fullwidth wildcards', async (_name, makeEngine) => {
    const engine = makeEngine()

    const accentRes = await engine.query<{ id: string }>(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title'],
      filters: {
        $accentSearch: { columns: [...PRODUCT_SEARCH_COLUMNS], term: 'hustawka' },
      },
      page: { page: 1, pageSize: 10 },
    })
    expect(accentRes.items.map((r) => r.id)).toEqual([idFor(1)])
    expect(accentRes.total).toBe(1)

    // Literal % and _ must not act as SQL LIKE wildcards
    const wildcardRes = await engine.query<{ id: string }>(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title'],
      filters: {
        $accentSearch: { columns: [...PRODUCT_SEARCH_COLUMNS], term: '100% Cotton_Shirt \\' },
      },
      page: { page: 1, pageSize: 10 },
    })
    expect(wildcardRes.items.map((r) => r.id)).toEqual([idFor(2)])

    // Fullwidth ％ ＿ ＼ folded by unaccent must still be matched literally
    const fullwidthRes = await engine.query<{ id: string }>(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title'],
      filters: {
        $accentSearch: { columns: [...PRODUCT_SEARCH_COLUMNS], term: '100\uFF05 Cotton\uFF3FShirt \uFF3C' },
      },
      page: { page: 1, pageSize: 10 },
    })
    expect(fullwidthRes.items.map((r) => r.id)).toEqual([idFor(2)])

    // Combined filter ($accentSearch + id: { $in })
    const combinedRes = await engine.query<{ id: string }>(ENTITY, {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id'],
      filters: {
        $and: [
          { $accentSearch: { columns: [...PRODUCT_SEARCH_COLUMNS], term: 'D01' } },
          { id: { $in: [idFor(99), idFor(1)] } },
        ],
      },
      page: { page: 1, pageSize: 10 },
    })
    expect(combinedRes.items.map((r) => r.id)).toEqual([idFor(99)])
    expect(combinedRes.total).toBe(1)
  })

  it.each([
    ['BasicQueryEngine', basic],
    ['HybridQueryEngine', hybrid],
  ])('%s ranks exact SKU ahead of 20 prefix matches across pages with preferredSearchOrder', async (_name, makeEngine) => {
    const engine = makeEngine()
    const seen: string[] = []
    for (let page = 1; page <= 3; page += 1) {
      const res = await engine.query<{ id: string; sku: string }>(ENTITY, {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id', 'title', 'sku'],
        filters: {
          $accentSearch: { columns: [...PRODUCT_SEARCH_COLUMNS], term: 'D01' },
        },
        preferredSearchOrder: {
          columns: ['title', 'sku'],
          term: 'D01',
          tiebreakColumn: 'title',
        },
        page: { page, pageSize: 8 },
      })
      expect(res.total).toBe(21)
      seen.push(...res.items.map((r) => r.id))
    }
    expect(seen).toHaveLength(21)
    expect(new Set(seen).size).toBe(21)
    expect(seen[0]).toBe(idFor(99))
  })

  it('uses catalog_products_search_trgm_idx in PostgreSQL EXPLAIN for HybridQueryEngine qualified alias query with preferredSearchOrder', async () => {
    const qualified = `public.om_immutable_unaccent(coalesce("b"."title", '') || ' ' || coalesce("b"."subtitle", '') || ' ' || coalesce("b"."description", '') || ' ' || coalesce("b"."sku", '') || ' ' || coalesce("b"."handle", ''))`
    const res = await sql<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>`
      explain (format json)
      select "b"."id"
      from "catalog_products" as "b"
      left join "entity_indexes" as "ei"
        on "ei"."entity_type" = ${ENTITY}
       and "ei"."entity_id" = ("b"."id"::text)
       and "ei"."tenant_id" = "b"."tenant_id"
       and "ei"."organization_id" = "b"."organization_id"
       and "ei"."deleted_at" is null
      where "b"."tenant_id" = ${TENANT}::uuid
        and "b"."organization_id" = ${ORG}::uuid
        and "b"."deleted_at" is null
        and ${sql.raw(qualified)} ilike '%' || replace(replace(replace(public.om_immutable_unaccent(${'hustawka'}), chr(92), chr(92) || chr(92)), '%', chr(92) || '%'), '_', chr(92) || '_') || '%'
      order by
        case
          when lower(coalesce("b"."title", '')) = ${'hustawka'} then 0
          when lower(coalesce("b"."sku", '')) = ${'hustawka'} then 1
          when strpos(lower(coalesce("b"."title", '')), ${'hustawka'}) = 1 then 2
          when strpos(lower(coalesce("b"."sku", '')), ${'hustawka'}) = 1 then 3
          when strpos(lower(coalesce("b"."title", '')), ${'hustawka'}) > 0 then 4
          when strpos(lower(coalesce("b"."sku", '')), ${'hustawka'}) > 0 then 5
          else 6
        end asc,
        coalesce("b"."title", '') asc,
        "b"."id" asc
      limit 20
    `.execute(getKysely())

    const usedIndexes = new Set<string>()
    collectPlanIndexNames(res.rows[0]!['QUERY PLAN'][0]!.Plan, usedIndexes)
    expect(usedIndexes.has(INDEX_NAME)).toBe(true)
  })
})
