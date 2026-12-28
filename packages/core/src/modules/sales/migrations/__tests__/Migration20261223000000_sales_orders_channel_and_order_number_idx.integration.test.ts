import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import {
  Migration20261223000000_sales_orders_channel_and_order_number_idx,
  SALES_ORDERS_CHANNEL_SCOPE_INDEX,
  SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX,
} from '../Migration20261223000000_sales_orders_channel_and_order_number_idx'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

function collectPlanIndexNames(node: Record<string, unknown>, out = new Set<string>()): Set<string> {
  if (typeof node['Index Name'] === 'string') {
    out.add(node['Index Name'])
  }
  const plans = node.Plans
  if (Array.isArray(plans)) {
    for (const child of plans) {
      if (child && typeof child === 'object') {
        collectPlanIndexNames(child as Record<string, unknown>, out)
      }
    }
  }
  return out
}

/**
 * Verifies #14070 against real PostgreSQL:
 * - `up` installs `pg_trgm` if missing and creates both partial indexes CONCURRENTLY;
 * - PostgreSQL planner selects `sales_orders_channel_scope_idx` for channel_id filters
 *   and `sales_orders_order_number_trgm_idx` for leading-wildcard `order_number ILIKE`;
 * - `up` is idempotent on retry, `down` drops both indexes cleanly without dropping
 *   `pg_trgm`, and `up` reapplies cleanly.
 */
describeWithPostgres('sales_orders channel_id and order_number trigram migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined
  let schema: string

  function database(): Client {
    if (!client) throw new Error('[internal] sales_orders index migration test database is not connected')
    return client
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(
      Migration20261223000000_sales_orders_channel_and_order_number_idx.prototype,
    ) as Migration20261223000000_sales_orders_channel_and_order_number_idx
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    expect(migration.isTransactional()).toBe(false)
    await migration[direction]()
    for (const statement of statements) {
      await database().query(statement)
    }
  }

  async function indexState(indexName: string): Promise<{ method: string; valid: boolean; partial: boolean } | undefined> {
    const result = await database().query<{ method: string; valid: boolean; partial: boolean }>(
      `select am.amname as method, i.indisvalid as valid, (i.indpred is not null) as partial
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_index i on i.indexrelid = c.oid
       join pg_am am on am.oid = c.relam
       where n.nspname = $1 and c.relname = $2`,
      [schema, indexName],
    )
    return result.rows[0]
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'sales_orders_idx_test',
        POSTGRES_USER: 'sales_orders_idx',
        POSTGRES_PASSWORD: 'sales_orders_idx',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'sales_orders_idx_test',
      user: 'sales_orders_idx',
      password: 'sales_orders_idx',
    })
    await client.connect()
  }, 120_000)

  beforeEach(async () => {
    schema = `sales_orders_idx_${randomUUID().replaceAll('-', '')}`
    await database().query(`create schema "${schema}"`)
    await database().query(`set search_path to "${schema}", public`)
    await database().query(`create table "sales_orders" (
      id uuid primary key,
      organization_id uuid not null,
      tenant_id uuid not null,
      order_number text not null,
      channel_id uuid null,
      deleted_at timestamptz null
    )`)
    await database().query(
      `create index "sales_orders_org_tenant_idx" on "sales_orders" ("organization_id", "tenant_id")`,
    )
  })

  afterEach(async () => {
    await database().query('set search_path to public')
    await database().query(`drop schema if exists "${schema}" cascade`)
  })

  afterAll(async () => {
    await client?.end()
    await postgres?.stop()
  })

  it('creates both partial indexes, satisfies planner EXPLAIN plans, supports retry and clean rollback', async () => {
    const orgId = randomUUID()
    const tenantId = randomUUID()
    const targetChannelId = randomUUID()
    const otherChannelIds = Array.from({ length: 19 }, () => randomUUID())

    await database().query(
      `insert into "sales_orders" (id, organization_id, tenant_id, order_number, channel_id, deleted_at)
       select
         gen_random_uuid(),
         $1::uuid,
         $2::uuid,
         'SO-PERF-' || lpad(g::text, 6, '0'),
         case
           when g % 100 = 0 then null
           when g % 50 = 1 then $3::uuid
           else ($4::uuid[])[1 + (g % 19)]
         end,
         case when g % 25 = 0 then now() else null end
       from generate_series(1, 5000) as g`,
      [orgId, tenantId, targetChannelId, otherChannelIds],
    )

    await migrate('up')

    expect(await indexState(SALES_ORDERS_CHANNEL_SCOPE_INDEX)).toEqual({
      method: 'btree',
      valid: true,
      partial: true,
    })
    expect(await indexState(SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX)).toEqual({
      method: 'gin',
      valid: true,
      partial: true,
    })

    await database().query(`analyze "sales_orders"`)

    const channelExplain = await database().query<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
      `explain (format json)
       select count(*) from "sales_orders"
       where "organization_id" in ($1)
         and "tenant_id" = $2
         and "deleted_at" is null
         and "channel_id" = $3`,
      [orgId, tenantId, targetChannelId],
    )
    const channelPlanIndexes = collectPlanIndexNames(channelExplain.rows[0]!['QUERY PLAN'][0]!.Plan)
    expect(channelPlanIndexes.has(SALES_ORDERS_CHANNEL_SCOPE_INDEX)).toBe(true)

    const ilikeExplain = await database().query<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
      `explain (format json)
       select count(*) from "sales_orders"
       where "organization_id" in ($1)
         and "tenant_id" = $2
         and "deleted_at" is null
         and "order_number" ilike $3`,
      [orgId, tenantId, '%SO-PERF-00012%'],
    )
    const ilikePlanIndexes = collectPlanIndexNames(ilikeExplain.rows[0]!['QUERY PLAN'][0]!.Plan)
    expect(ilikePlanIndexes.has(SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX)).toBe(true)

    // Retry over existing indexes succeeds.
    await migrate('up')
    expect(await indexState(SALES_ORDERS_CHANNEL_SCOPE_INDEX)).toEqual({
      method: 'btree',
      valid: true,
      partial: true,
    })
    expect(await indexState(SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX)).toEqual({
      method: 'gin',
      valid: true,
      partial: true,
    })

    // Rollback drops both indexes and keeps pg_trgm installed.
    await migrate('down')
    expect(await indexState(SALES_ORDERS_CHANNEL_SCOPE_INDEX)).toBeUndefined()
    expect(await indexState(SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX)).toBeUndefined()
    const ext = await database().query<{ extname: string }>(
      `select extname from pg_extension where extname = 'pg_trgm'`,
    )
    expect(ext.rows).toHaveLength(1)

    // Reapply works cleanly.
    await migrate('up')
    expect(await indexState(SALES_ORDERS_CHANNEL_SCOPE_INDEX)).toEqual({
      method: 'btree',
      valid: true,
      partial: true,
    })
    expect(await indexState(SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX)).toEqual({
      method: 'gin',
      valid: true,
      partial: true,
    })
  })
})
