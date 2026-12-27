import { randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { EntityIndexRow } from '../data/entities'
import { Migration20261221200500_query_index } from '../migrations/Migration20261221200500_query_index'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const ACTIVE_INDEX_NAME = 'entity_indexes_type_tenant_org_active_idx'

type IndexState = {
  name: string
  valid: boolean
  ready: boolean
  definition: string
}

type PlanNode = {
  'Node Type'?: string
  'Index Name'?: string
  'Heap Fetches'?: number
  Plans?: PlanNode[]
}

function collectPlanNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)]
}

describeWithPostgres('active coverage partial index migration against PostgreSQL (#13708)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined

  function database(): MikroORM {
    if (!orm) throw new Error('[internal] Active coverage index migration test database is unavailable')
    return orm
  }

  async function findIndex(name: string): Promise<IndexState | undefined> {
    const rows = await database().em.getConnection().execute<IndexState[]>(
      `select index_class.relname as name,
              index_state.indisvalid as valid,
              index_state.indisready as ready,
              pg_get_indexdef(index_state.indexrelid) as definition
         from pg_index index_state
         join pg_class index_class on index_class.oid = index_state.indexrelid
        where index_state.indrelid = 'entity_indexes'::regclass
          and index_class.relname = ?`,
      [name],
    )
    return rows[0]
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const current = database()
    const driver = current.em.getDriver()
    const runner = new MigrationRunner(driver, { transactional: true }, current.config)
    await runner.run(new Migration20261221200500_query_index(driver, current.config), direction)
  }

  async function explainJson(sql: string, params: unknown[]): Promise<PlanNode> {
    const rows = await database().em.getConnection().execute<Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
      params,
    )
    return rows[0]['QUERY PLAN'][0].Plan
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'active_coverage_index_migration',
        POSTGRES_USER: 'index_test',
        POSTGRES_PASSWORD: 'index_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'active_coverage_index_migration',
      user: 'index_test',
      password: 'index_test',
      entities: [EntityIndexRow],
      pool: { min: 0, max: 4 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 60_000)

  it('creates the partial index concurrently, uses Index Only Scan with 0 heap fetches for tenant and tenant+org coverage counts, and rolls back cleanly', async () => {
    const connection = database().em.getConnection()
    const targetTenant = randomUUID()
    const otherTenant = randomUUID()
    const targetOrg = randomUUID()
    const otherOrg = randomUUID()

    // Start from pre-migration state without the new partial index
    await connection.execute(`drop index if exists "${ACTIVE_INDEX_NAME}"`)
    expect(await findIndex(ACTIVE_INDEX_NAME)).toBeUndefined()
    expect(await findIndex('entity_indexes_type_tenant_idx')).toBeDefined()

    // Seed rows with non-trivial JSONB payloads so the table spans many heap pages,
    // matching production conditions where a heap scan is much more expensive than an
    // Index Only Scan on a narrow partial index.
    const filler = 'x'.repeat(1024)
    await connection.execute(
      `insert into entity_indexes (id, entity_type, entity_id, organization_id, tenant_id, doc, index_version, created_at, updated_at, deleted_at)
       select
         gen_random_uuid(),
         case when g % 4 = 0 then 'catalog:catalog_price_history_entry'
              when g % 4 = 1 then 'catalog:catalog_product_price'
              else 'catalog:catalog_product' end,
         gen_random_uuid()::text,
         case when g % 3 = 0 then ?::uuid else ?::uuid end,
         case when g % 2 = 0 then ?::uuid else ?::uuid end,
         jsonb_build_object('seq', g, 'pad', ?::text),
         1,
         now(),
         now(),
         case when g % 5 = 0 then now() else null end
       from generate_series(1, 4000) as g`,
      [targetOrg, otherOrg, targetTenant, otherTenant, filler],
    )

    // Run migration up outside a transaction and verify index metadata
    await migrate('up')
    const created = await findIndex(ACTIVE_INDEX_NAME)
    expect(created).toMatchObject({
      name: ACTIVE_INDEX_NAME,
      valid: true,
      ready: true,
    })
    expect(created?.definition).toContain('(entity_type, tenant_id, organization_id)')
    expect(created?.definition).toContain('WHERE (deleted_at IS NULL)')
    expect(await findIndex('entity_indexes_type_tenant_idx')).toBeDefined()

    // Update visibility map & planner statistics
    await connection.execute('VACUUM ANALYZE entity_indexes')

    // 1. Tenant-scoped active count (no organization_id filter)
    const tenantSql = `SELECT count(*) AS count FROM entity_indexes WHERE entity_type = ? AND tenant_id = ? AND deleted_at IS NULL`
    const tenantParams = ['catalog:catalog_price_history_entry', targetTenant]
    const [tenantCountRow] = await connection.execute<Array<{ count: string }>>(tenantSql, tenantParams)
    expect(Number(tenantCountRow.count)).toBeGreaterThan(0)

    const tenantPlan = await explainJson(tenantSql, tenantParams)
    const tenantIndexOnly = collectPlanNodes(tenantPlan).find(
      (node) => node['Node Type'] === 'Index Only Scan' && node['Index Name'] === ACTIVE_INDEX_NAME,
    )
    expect(tenantIndexOnly).toBeDefined()
    expect(tenantIndexOnly?.['Heap Fetches']).toBe(0)

    // 2. Tenant + organization-scoped active count
    const tenantOrgSql = `SELECT count(*) AS count FROM entity_indexes WHERE entity_type = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL`
    const tenantOrgParams = ['catalog:catalog_price_history_entry', targetTenant, targetOrg]
    const [tenantOrgCountRow] = await connection.execute<Array<{ count: string }>>(tenantOrgSql, tenantOrgParams)
    expect(Number(tenantOrgCountRow.count)).toBeGreaterThan(0)
    expect(Number(tenantOrgCountRow.count)).toBeLessThan(Number(tenantCountRow.count))

    const tenantOrgPlan = await explainJson(tenantOrgSql, tenantOrgParams)
    const tenantOrgIndexOnly = collectPlanNodes(tenantOrgPlan).find(
      (node) => node['Node Type'] === 'Index Only Scan' && node['Index Name'] === ACTIVE_INDEX_NAME,
    )
    expect(tenantOrgIndexOnly).toBeDefined()
    expect(tenantOrgIndexOnly?.['Heap Fetches']).toBe(0)

    // Verify idempotent re-run of up() and clean down()
    await migrate('up')
    expect(await findIndex(ACTIVE_INDEX_NAME)).toMatchObject({ valid: true, ready: true })

    await migrate('down')
    expect(await findIndex(ACTIVE_INDEX_NAME)).toBeUndefined()
    expect(await findIndex('entity_indexes_type_tenant_idx')).toBeDefined()
  }, 60_000)
})
