import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { Migration20261005150824_catalog } from '../Migration20261005150824_catalog'
import { Migration20261221205006_catalog } from '../Migration20261221205006_catalog'

const postgresUrl = process.env.OM_CATALOG_MIGRATION_PG_URL ?? process.env.OM_OMNIBUS_PG_URL
const describeWithPostgres = postgresUrl || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const PARTIAL_INDEXES = {
  catalog_price_history_product_channel_idx:
    'CREATE INDEX catalog_price_history_product_channel_idx ON {schema}.catalog_price_history_entries USING btree (tenant_id, organization_id, product_id, channel_id, price_kind_id, currency_code, recorded_at DESC) WHERE (channel_id IS NOT NULL)',
  catalog_price_history_variant_channel_idx:
    'CREATE INDEX catalog_price_history_variant_channel_idx ON {schema}.catalog_price_history_entries USING btree (tenant_id, organization_id, variant_id, channel_id, price_kind_id, currency_code, recorded_at DESC) WHERE (channel_id IS NOT NULL)',
  catalog_price_history_offer_idx:
    'CREATE INDEX catalog_price_history_offer_idx ON {schema}.catalog_price_history_entries USING btree (tenant_id, organization_id, offer_id, price_kind_id, currency_code, recorded_at DESC) WHERE (offer_id IS NOT NULL)',
}

const NON_PARTIAL_INDEXES = {
  catalog_price_history_product_channel_idx:
    'CREATE INDEX catalog_price_history_product_channel_idx ON {schema}.catalog_price_history_entries USING btree (tenant_id, organization_id, product_id, channel_id, price_kind_id, currency_code, recorded_at DESC)',
  catalog_price_history_variant_channel_idx:
    'CREATE INDEX catalog_price_history_variant_channel_idx ON {schema}.catalog_price_history_entries USING btree (tenant_id, organization_id, variant_id, channel_id, price_kind_id, currency_code, recorded_at DESC)',
  catalog_price_history_offer_idx:
    'CREATE INDEX catalog_price_history_offer_idx ON {schema}.catalog_price_history_entries USING btree (tenant_id, organization_id, offer_id, price_kind_id, currency_code, recorded_at DESC)',
}

describeWithPostgres('Migration20261221205006_catalog partial price-history indexes against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client
  const schema = `price_history_partial_${randomUUID().replaceAll('-', '')}`

  async function runMigration(
    MigrationClass: typeof Migration20261005150824_catalog | typeof Migration20261221205006_catalog,
    direction: 'up' | 'down',
  ) {
    const migration = Object.create(MigrationClass.prototype) as InstanceType<typeof MigrationClass>
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    for (const statement of statements) await client.query(statement)
  }

  async function installedIndexes(): Promise<Record<string, { definition: string; valid: boolean }>> {
    const result = await client.query<{ name: string; definition: string; valid: boolean }>(
      `select index_class.relname as name, pg_get_indexdef(index_class.oid) as definition, idx.indisvalid as valid
       from pg_index idx
       join pg_class index_class on index_class.oid = idx.indexrelid
       join pg_namespace ns on ns.oid = index_class.relnamespace
       where ns.nspname = $1 and index_class.relname = any($2)`,
      [schema, Object.keys(PARTIAL_INDEXES)],
    )
    return Object.fromEntries(result.rows.map((row) => [row.name, { definition: row.definition, valid: row.valid }]))
  }

  async function planFor(sql: string, params: unknown[]): Promise<string> {
    await client.query('set enable_seqscan = off')
    try {
      const result = await client.query<{ 'QUERY PLAN': string }>(`explain ${sql}`, params)
      return result.rows.map((row) => row['QUERY PLAN']).join('\n')
    } finally {
      await client.query('reset enable_seqscan')
    }
  }

  beforeAll(async () => {
    if (!postgresUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16')
        .withEnvironment({ POSTGRES_DB: 'catalog_partial_test', POSTGRES_USER: 'catalog_partial', POSTGRES_PASSWORD: 'catalog_partial' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
    }
    client = new Client({
      ...(postgresUrl ? { connectionString: postgresUrl } : {
        host: postgres!.getHost(),
        port: postgres!.getMappedPort(5432),
        database: 'catalog_partial_test',
        user: 'catalog_partial',
        password: 'catalog_partial',
      }),
      ...getPgSessionConfig(),
    })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
    await runMigration(Migration20261005150824_catalog, 'up')
  }, 120_000)

  beforeEach(async () => {
    await runMigration(Migration20261221205006_catalog, 'down')
  })

  afterAll(async () => {
    try {
      if (client) {
        try {
          await client.query(`drop schema if exists "${schema}" cascade`)
        } finally {
          await client.end()
        }
      }
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('converts all three indexes to partial indexes with recorded_at DESC on up() and restores non-partial indexes on down()', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const productId = randomUUID()
    const variantId = randomUUID()
    const offerId = randomUUID()
    const channelId = randomUUID()
    const priceKindId = randomUUID()
    const now = new Date('2026-12-21T12:00:00.000Z').toISOString()

    await client.query(
      `insert into catalog_price_history_entries
         (id, tenant_id, organization_id, price_id, product_id, variant_id, offer_id, channel_id,
          price_kind_id, price_kind_code, currency_code, recorded_at, change_type, source)
       values
         ($1, $2, $3, $4, $5, null, null, null, $6, 'regular', 'EUR', $7, 'create', 'api'),
         ($8, $2, $3, $9, $5, $10, $11, $12, $6, 'sale', 'EUR', $7, 'create', 'api')`,
      [randomUUID(), tenantId, orgId, randomUUID(), productId, priceKindId, now, randomUUID(), randomUUID(), variantId, offerId, channelId],
    )

    await runMigration(Migration20261221205006_catalog, 'up')
    const upIndexes = await installedIndexes()
    for (const [name, definition] of Object.entries(PARTIAL_INDEXES)) {
      expect(upIndexes[name]).toEqual({ definition: definition.replace('{schema}', schema), valid: true })
    }

    const afterUp = await client.query<{ count: string }>(
      'select count(*)::text as count from catalog_price_history_entries where tenant_id = $1 and organization_id = $2',
      [tenantId, orgId],
    )
    expect(afterUp.rows[0]?.count).toBe('2')

    await runMigration(Migration20261221205006_catalog, 'down')
    const downIndexes = await installedIndexes()
    for (const [name, definition] of Object.entries(NON_PARTIAL_INDEXES)) {
      expect(downIndexes[name]).toEqual({ definition: definition.replace('{schema}', schema), valid: true })
    }

    await runMigration(Migration20261221205006_catalog, 'up')
    const reappliedIndexes = await installedIndexes()
    for (const [name, definition] of Object.entries(PARTIAL_INDEXES)) {
      expect(reappliedIndexes[name]).toEqual({ definition: definition.replace('{schema}', schema), valid: true })
    }
  })

  it('keeps channel-filtered price history queries and fetchOmnibusFirstOfferIds on the partial indexes', async () => {
    await runMigration(Migration20261221205006_catalog, 'up')
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const productId = randomUUID()
    const variantId = randomUUID()
    const offerId = randomUUID()
    const channelId = randomUUID()
    const priceKindId = randomUUID()

    const productChannelPlan = await planFor(
      `select id from catalog_price_history_entries
       where tenant_id = $1 and organization_id = $2 and product_id = $3
         and channel_id = $4 and price_kind_id = $5 and currency_code = $6
       order by recorded_at desc, id desc limit 20`,
      [tenantId, orgId, productId, channelId, priceKindId, 'EUR'],
    )
    expect(productChannelPlan).toContain('catalog_price_history_product_channel_idx')

    const variantChannelPlan = await planFor(
      `select id from catalog_price_history_entries
       where tenant_id = $1 and organization_id = $2 and variant_id = $3
         and channel_id = $4 and price_kind_id = $5 and currency_code = $6
       order by recorded_at desc, id desc limit 20`,
      [tenantId, orgId, variantId, channelId, priceKindId, 'EUR'],
    )
    expect(variantChannelPlan).toContain('catalog_price_history_variant_channel_idx')

    const firstOfferPlan = await planFor(
      `with w as (
         select * from unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::uuid[])
           with ordinality as t(tenant_id, organization_id, offer_id, price_kind_id, currency_code, channel_id, ord)
       )
       select w.ord, first_offer.id
       from w
       cross join lateral (
         select h.id from catalog_price_history_entries h
         where h.tenant_id = w.tenant_id
           and h.organization_id = w.organization_id
           and h.offer_id = w.offer_id
           and h.price_kind_id = w.price_kind_id
           and h.currency_code = w.currency_code
           and (h.channel_id = w.channel_id or h.channel_id is null)
           and h.change_type <> 'delete'
           and not (h.change_type = 'undo' and h.metadata->>'undoneCommand' = 'catalog.prices.create')
         order by h.recorded_at asc, h.id asc
         limit 1
       ) first_offer`,
      [[tenantId], [orgId], [offerId], [priceKindId], ['EUR'], [channelId]],
    )
    expect(firstOfferPlan).toContain('catalog_price_history_offer_idx')
  })
})
