/**
 * Real PostgreSQL plan & semantics regression guard for #13730:
 * `buildGroupedJoinFilterPredicates()` must not wrap `$or` join branches in a
 * dummy `(select 1) as om_grouped_join` `EXISTS` subquery, and positive grouped
 * join branches (1-hop and 2-hop) must compile to uncorrelated `IN (SELECT ...)`
 * so PostgreSQL plans them as set-oriented `Hashed SubPlan` / `Hash` / `Semi Join`
 * rather than correlated per-row `SubPlan` loops. Meanwhile `$exists: false`
 * must stay on correlated `NOT EXISTS` to preserve SQL 3-valued `NULL` semantics.
 *
 * Gated on OM_COUNT_CAP_PG_URL (a throwaway database). The suite creates a
 * private random schema and drops it in `afterAll`. Example:
 *   docker run --rm -d -p 54329:5432 -e POSTGRES_PASSWORD=t postgres:16
 *   OM_COUNT_CAP_PG_URL=postgres://postgres:t@localhost:54329/postgres yarn jest grouped-join-plan.pg
 */
import crypto from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { BasicQueryEngine, clearColumnExistsCache } from '../engine'
import type { QueryJoinEdge } from '../types'

const PG_URL = process.env.OM_COUNT_CAP_PG_URL
const maybe = PG_URL ? describe : describe.skip

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ENTITY = 'plancheck:om_plancheck_price'

const JOINS: QueryJoinEdge[] = [
  {
    alias: 'price_product',
    table: 'om_plancheck_products',
    from: { field: 'product_id' },
    to: { field: 'id' },
  },
  {
    alias: 'price_variant',
    table: 'om_plancheck_variants',
    from: { field: 'variant_id' },
    to: { field: 'id' },
  },
  {
    alias: 'price_variant_product',
    table: 'om_plancheck_products',
    from: { alias: 'price_variant', field: 'product_id' },
    to: { field: 'id' },
  },
]

function collectPlanNodes(node: any, out: any[] = []): any[] {
  if (!node) return out
  out.push(node)
  for (const child of node.Plans ?? []) collectPlanNodes(child, out)
  return out
}

function interpolateParams(queryText: string, params: unknown[]): string {
  return queryText.replace(/\$(\d+)/g, (_, n) => {
    const value = params[Number(n) - 1]
    if (value === null || value === undefined) return 'NULL'
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return `'${String(value).replace(/'/g, "''")}'`
  })
}

maybe('grouped $or join predicate plans & semantics against PostgreSQL (#13730)', () => {
  jest.setTimeout(60_000)
  const schema = `om_test_gj_${crypto.randomBytes(8).toString('hex')}`
  let db: Kysely<any>
  let adminPool: Pool | undefined
  let schemaCreated = false
  let sqlLog: string[] = []
  let paramLog: unknown[][] = []

  const ID_PROD_MATCH = '33333333-3333-4333-8333-000000000001'
  const ID_PROD_VIA_VARIANT = '33333333-3333-4333-8333-000000000002'
  const ID_PROD_DELETED = '33333333-3333-4333-8333-000000000003'
  const ID_VAR_DIRECT = '44444444-4444-4444-8444-000000000001'
  const ID_VAR_FOR_PROD = '44444444-4444-4444-8444-000000000002'
  const ID_VAR_DELETED = '44444444-4444-4444-8444-000000000003'
  const ID_PRICE_PROD_MATCH = '55555555-5555-4555-8555-000000000001'
  const ID_PRICE_VAR_MATCH = '55555555-5555-4555-8555-000000000002'
  const ID_PRICE_2HOP_MATCH = '55555555-5555-4555-8555-000000000003'
  const ID_PRICE_NULL_FKS = '55555555-5555-4555-8555-000000000004'
  const ID_PRICE_DELETED_VAR = '55555555-5555-4555-8555-000000000005'
  const ID_PRICE_DELETED_PROD = '55555555-5555-4555-8555-000000000006'

  beforeAll(async () => {
    clearColumnExistsCache()
    adminPool = new Pool({ connectionString: PG_URL, max: 2 })
    await adminPool.query(`create schema "${schema}"`)
    schemaCreated = true

    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: PG_URL, options: `-c search_path=${schema}`, max: 2 }),
      }),
      log(event) {
        if (event.level === 'query') {
          sqlLog.push(event.query.sql)
          paramLog.push([...event.query.parameters])
        }
      },
    })

    await sql`create table om_plancheck_products (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz,
      title text not null,
      sku text not null
    )`.execute(db)

    await sql`create table om_plancheck_variants (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz,
      product_id uuid,
      sku text not null
    )`.execute(db)

    await sql`create table om_plancheck_prices (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz,
      kind text not null,
      product_id uuid,
      variant_id uuid
    )`.execute(db)

    await db.insertInto('om_plancheck_products').values([
      { id: ID_PROD_MATCH, tenant_id: TENANT, organization_id: ORG, deleted_at: null, title: 'Needle Alpha Product', sku: 'P-ALPHA' },
      { id: ID_PROD_VIA_VARIANT, tenant_id: TENANT, organization_id: ORG, deleted_at: null, title: 'Needle Beta 2Hop', sku: 'P-BETA' },
      { id: ID_PROD_DELETED, tenant_id: TENANT, organization_id: ORG, deleted_at: new Date(), title: 'Needle Deleted Product', sku: 'P-DEL' },
    ]).execute()

    await db.insertInto('om_plancheck_variants').values([
      { id: ID_VAR_DIRECT, tenant_id: TENANT, organization_id: ORG, deleted_at: null, product_id: null, sku: 'NEEDLE-VAR-SKU' },
      { id: ID_VAR_FOR_PROD, tenant_id: TENANT, organization_id: ORG, deleted_at: null, product_id: ID_PROD_VIA_VARIANT, sku: 'PLAIN-VAR-SKU' },
      { id: ID_VAR_DELETED, tenant_id: TENANT, organization_id: ORG, deleted_at: new Date(), product_id: ID_PROD_VIA_VARIANT, sku: 'DEL-VAR-SKU' },
    ]).execute()

    await db.insertInto('om_plancheck_prices').values([
      { id: ID_PRICE_PROD_MATCH, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: ID_PROD_MATCH, variant_id: null },
      { id: ID_PRICE_VAR_MATCH, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: null, variant_id: ID_VAR_DIRECT },
      { id: ID_PRICE_2HOP_MATCH, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: null, variant_id: ID_VAR_FOR_PROD },
      { id: ID_PRICE_NULL_FKS, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: null, variant_id: null },
      { id: ID_PRICE_DELETED_VAR, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: null, variant_id: ID_VAR_DELETED },
      { id: ID_PRICE_DELETED_PROD, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: ID_PROD_DELETED, variant_id: null },
    ]).execute()

    // Seed enough filler rows so PostgreSQL chooses realistic hash/semi-join plans.
    const fillerProducts: Array<Record<string, unknown>> = []
    const fillerVariants: Array<Record<string, unknown>> = []
    const fillerPrices: Array<Record<string, unknown>> = []
    for (let i = 10; i < 110; i++) {
      const pid = `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`
      const vid = `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`
      const prId = `55555555-5555-4555-8555-${String(i).padStart(12, '0')}`
      fillerProducts.push({ id: pid, tenant_id: TENANT, organization_id: ORG, deleted_at: null, title: `Filler ${i}`, sku: `FP-${i}` })
      fillerVariants.push({ id: vid, tenant_id: TENANT, organization_id: ORG, deleted_at: null, product_id: pid, sku: `FV-${i}` })
      fillerPrices.push({ id: prId, tenant_id: TENANT, organization_id: ORG, deleted_at: null, kind: 'regular', product_id: pid, variant_id: vid })
    }
    await db.insertInto('om_plancheck_products').values(fillerProducts).execute()
    await db.insertInto('om_plancheck_variants').values(fillerVariants).execute()
    await db.insertInto('om_plancheck_prices').values(fillerPrices).execute()

    await sql`analyze om_plancheck_products`.execute(db)
    await sql`analyze om_plancheck_variants`.execute(db)
    await sql`analyze om_plancheck_prices`.execute(db)
  })

  afterAll(async () => {
    await db?.destroy()
    if (adminPool) {
      if (schemaCreated) await adminPool.query(`drop schema if exists "${schema}" cascade`)
      await adminPool.end()
    }
    clearColumnExistsCache()
  })

  const makeEngine = () => new BasicQueryEngine({} as any, () => db)
  const baseOpts = {
    tenantId: TENANT,
    organizationId: ORG,
    fields: ['id'],
    joins: JOINS,
    page: { page: 1, pageSize: 200 },
  }

  test('2-hop $or join query has no om_grouped_join and no correlated per-row SubPlan', async () => {
    sqlLog = []
    paramLog = []

    const result = await makeEngine().query(ENTITY, {
      ...baseOpts,
      filters: {
        $or: [
          { kind: { $ilike: '%needle%' } },
          { 'price_product.deleted_at': null, 'price_product.title': { $ilike: '%needle%' } },
          { 'price_variant.deleted_at': null, 'price_variant.sku': { $ilike: '%needle%' } },
          {
            'price_variant.deleted_at': null,
            'price_variant_product.deleted_at': null,
            'price_variant_product.title': { $ilike: '%needle%' },
          },
        ],
      },
    })

    expect(result.items.map((r: any) => r.id).sort()).toEqual([
      ID_PRICE_PROD_MATCH,
      ID_PRICE_VAR_MATCH,
      ID_PRICE_2HOP_MATCH,
    ].sort())
    expect(result.total).toBe(3)

    const priceSqlIdx = sqlLog.findIndex((s) => s.includes('from "om_plancheck_prices"') && !/count\(\*\)/i.test(s))
    expect(priceSqlIdx).toBeGreaterThanOrEqual(0)
    const queryText = sqlLog[priceSqlIdx]
    const queryParams = paramLog[priceSqlIdx]

    expect(queryText).not.toContain('om_grouped_join')
    expect(queryText).not.toMatch(/exists\s*\(\s*select\s+1/i)

    const explained = await sql
      .raw(`explain (analyze, format json) ${interpolateParams(queryText, queryParams)}`)
      .execute(db)
    const plan = (explained.rows[0] as any)['QUERY PLAN'][0].Plan
    const allNodes = collectPlanNodes(plan)
    const planText = JSON.stringify(plan)

    // No om_grouped_join anywhere in the plan.
    expect(planText).not.toContain('om_grouped_join')

    // Every SubPlan node in the 2-hop $or query must be uncorrelated and hashed
    // (loops <= 1, never executed per outer row) rather than a correlated per-row SubPlan.
    const subplanNodes = allNodes.filter((n) => n['Parent Relationship'] === 'SubPlan')
    expect(subplanNodes.length).toBeGreaterThanOrEqual(3)
    for (const subNode of subplanNodes) {
      expect(Number(subNode['Actual Loops'] ?? 0)).toBeLessThanOrEqual(1)
      expect(JSON.stringify(subNode)).not.toContain('om_plancheck_prices')
    }

    const baseScan = allNodes.find((n) => n['Relation Name'] === 'om_plancheck_prices')
    expect(baseScan).toBeTruthy()
    const baseFilter = String(baseScan['Filter'] ?? '')
    expect(baseFilter).toMatch(/hashed SubPlan \d+/)
    // Strip all "(hashed SubPlan N)" occurrences; no un-hashed "SubPlan N" may remain.
    expect(baseFilter.replace(/hashed SubPlan \d+/g, '')).not.toMatch(/SubPlan \d+/)
  })

  test('worst-case no-match 2-hop $or search executes every SubPlan once (loops=1)', async () => {
    sqlLog = []
    paramLog = []

    const result = await makeEngine().query(ENTITY, {
      ...baseOpts,
      filters: {
        $or: [
          { kind: { $ilike: '%definitely_no_match_xyz%' } },
          { 'price_product.deleted_at': null, 'price_product.title': { $ilike: '%definitely_no_match_xyz%' } },
          { 'price_variant.deleted_at': null, 'price_variant.sku': { $ilike: '%definitely_no_match_xyz%' } },
          {
            'price_variant.deleted_at': null,
            'price_variant_product.deleted_at': null,
            'price_variant_product.title': { $ilike: '%definitely_no_match_xyz%' },
          },
        ],
      },
    })

    expect(result.items).toEqual([])
    expect(result.total).toBe(0)

    const priceSqlIdx = sqlLog.findIndex((s) => s.includes('from "om_plancheck_prices"') && !/count\(\*\)/i.test(s))
    expect(priceSqlIdx).toBeGreaterThanOrEqual(0)
    const explained = await sql
      .raw(`explain (analyze, format json) ${interpolateParams(sqlLog[priceSqlIdx], paramLog[priceSqlIdx])}`)
      .execute(db)
    const plan = (explained.rows[0] as any)['QUERY PLAN'][0].Plan
    const allNodes = collectPlanNodes(plan)
    const subplanNodes = allNodes.filter((n) => n['Parent Relationship'] === 'SubPlan')
    expect(subplanNodes.length).toBeGreaterThanOrEqual(3)
    for (const subNode of subplanNodes) {
      expect(Number(subNode['Actual Loops'] ?? 0)).toBe(1)
    }
  })

  test('$exists: false in $or preserves NULL FK semantics (matches rows with NULL product_id)', async () => {
    const result = await makeEngine().query(ENTITY, {
      ...baseOpts,
      filters: {
        $or: [
          { 'price_product.id': { $exists: false } },
          { 'price_product.sku': { $eq: 'P-ALPHA' } },
        ],
      },
    })

    const matchedIds = result.items.map((r: any) => r.id)
    expect(matchedIds).toContain(ID_PRICE_NULL_FKS)
    expect(matchedIds).toContain(ID_PRICE_VAR_MATCH)
    expect(matchedIds).toContain(ID_PRICE_2HOP_MATCH)
    expect(matchedIds).toContain(ID_PRICE_DELETED_VAR)
    expect(matchedIds).toContain(ID_PRICE_PROD_MATCH)
    expect(result.total).toBe(result.items.length)
  })
})
