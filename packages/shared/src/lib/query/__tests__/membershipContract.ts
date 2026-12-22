import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { getPgSessionConfig, resolveDbSessionTimeZone } from '../../db/session'
import type { QueryEngine, QueryOptions } from '../types'

const tenant = '11111111-1111-4111-8111-111111111111'
const org = '22222222-2222-4222-8222-222222222222'
const entity = 'capcheck:om_membership_order'
const openId = randomUUID()
const closedId = randomUUID()
const unsetId = randomUUID()
const all = [openId, closedId, unsetId]
const rows = [
  { id: openId, tenant, org, status: 'open', labels: ['blue', 'green'] },
  { id: closedId, tenant, org, status: 'closed', labels: ['green'] },
  { id: unsetId, tenant, org, status: null, labels: [] },
  { id: randomUUID(), tenant: randomUUID(), org, status: 'closed', labels: ['blue'] },
  { id: randomUUID(), tenant, org: randomUUID(), status: 'closed', labels: ['blue'] },
]

type MembershipCase = { name: string; filters: QueryOptions['filters']; ids: string[] }
const cases: MembershipCase[] = [
  { name: 'empty inclusion', filters: { id: { $in: [] } }, ids: [] },
  { name: 'empty exclusion', filters: { id: { $nin: [] } }, ids: all },
  { name: 'empty inclusion in an OR', filters: { $or: [{ id: { $in: [] } }, { status: 'closed' }] }, ids: [closedId] },
  { name: 'unconstrained OR alternative', filters: { $or: [{ status: 'closed' }, {}] }, ids: all },
  { name: 'nested disjunction', filters: { $or: [{ id: { $in: [] } }, { $or: [{ status: 'closed' }, { status: 'open' }] }] }, ids: [openId, closedId] },
  { name: 'scalar inclusion', filters: { status: { $in: 'open' } }, ids: [openId] },
  { name: 'scalar exclusion with a null column', filters: { status: { $nin: 'open' } }, ids: [closedId] },
  { name: 'empty exclusion includes null', filters: { status: { $nin: [] } }, ids: all },
  { name: 'multi-value inclusion omits missing fields', filters: { 'cf:labels': { $in: ['blue'] } }, ids: [openId] },
]

export function membershipContract(url: string | undefined, plan: 'base' | 'index', makeEngine: (db: Kysely<unknown>) => QueryEngine) {
  const suite = url ? describe : describe.skip
  suite(`PostgreSQL membership filters (${plan})`, () => {
    const schema = 'membership_' + randomUUID().replaceAll('-', '')
    const statements: string[] = []
    let db: Kysely<unknown>
    let created = false

    beforeAll(async () => {
      const connection = new URL(url!)
      const session = getPgSessionConfig()
      const options = [connection.searchParams.get('options'), session.options, `-c search_path=${schema}`].filter(Boolean).join(' ')
      connection.searchParams.delete('options')
      db = new Kysely({
        dialect: new PostgresDialect({ pool: new Pool({ connectionString: connection.toString(), ...session, options, max: 2 }) }),
        log(event) { statements.push(event.query.sql) },
      })
      await sql`create schema ${sql.id(schema)}`.execute(db)
      created = true
      await sql`create table om_membership_orders (
        id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
        deleted_at timestamptz, status text
      )`.execute(db)
      await sql`create table custom_field_defs (
        id uuid primary key default gen_random_uuid(), entity_id text, key text, kind text,
        config_json jsonb, is_active boolean default true, tenant_id uuid, organization_id uuid,
        updated_at timestamptz, deleted_at timestamptz
      )`.execute(db)
      await sql`insert into custom_field_defs (entity_id, key, kind, config_json, tenant_id)
        values (${entity}, 'labels', 'select', '{"multi":true}', ${tenant})`.execute(db)
      if (plan === 'index') {
        await sql`create table entity_index_coverage (
          id uuid primary key default gen_random_uuid(), entity_type text, tenant_id uuid, organization_id uuid,
          with_deleted boolean, base_count integer, indexed_count integer, vector_indexed_count integer, refreshed_at timestamptz,
          unique (entity_type, tenant_id, organization_id, with_deleted)
        )`.execute(db)
        await sql`create table custom_entities (id serial primary key, entity_id text, is_active boolean default true)`.execute(db)
        await sql`create table entity_indexes (
          id uuid primary key default gen_random_uuid(), entity_type text, entity_id text, organization_id uuid,
          tenant_id uuid, doc jsonb, created_at timestamptz default now(), updated_at timestamptz default now(), deleted_at timestamptz
        )`.execute(db)
      } else {
        await sql`create table custom_field_values (
          id uuid primary key default gen_random_uuid(), entity_id text, record_id text, field_key text,
          tenant_id uuid, organization_id uuid, value_text text, value_multiline text, value_int integer,
          value_float double precision, value_bool boolean
        )`.execute(db)
      }
      for (const row of rows) {
        await sql`insert into om_membership_orders (id, tenant_id, organization_id, status)
          values (${row.id}, ${row.tenant}, ${row.org}, ${row.status})`.execute(db)
        if (plan === 'index') {
          const doc = row.labels.length ? { 'cf:labels': row.labels } : {}
          await sql`insert into entity_indexes (entity_type, entity_id, tenant_id, organization_id, doc)
            values (${entity}, ${row.id}, ${row.tenant}, ${row.org}, ${JSON.stringify(doc)})`.execute(db)
        } else {
          for (const label of row.labels) {
            await sql`insert into custom_field_values (entity_id, record_id, field_key, tenant_id, organization_id, value_text)
              values (${entity}, ${row.id}, 'labels', ${row.tenant}, ${row.org}, ${label})`.execute(db)
          }
        }
      }
    })

    afterAll(async () => {
      try {
        if (created) await sql`drop schema ${sql.id(schema)} cascade`.execute(db)
      } finally {
        await db?.destroy()
      }
    })

    test('preserves the configured time zone and isolates the schema', async () => {
      const result = await sql<{ zone: string; namespace: string }>`
        select current_setting('TimeZone') as zone, current_schema() as namespace
      `.execute(db)
      expect(result.rows[0].namespace).toBe(schema)
      const zone = resolveDbSessionTimeZone()
      if (zone) expect(result.rows[0].zone).toBe(zone)
    })

    test.each(cases)('$name', async ({ filters, ids }) => {
      statements.length = 0
      const result = await makeEngine(db).query<{ id: string }>(entity, {
        tenantId: tenant, organizationId: org, fields: ['id'], filters, page: { page: 1, pageSize: 10 },
      })
      expect(result.items.map((row) => row.id).sort()).toEqual([...ids].sort())
      expect(result.total).toBe(ids.length)
      if (filters && 'cf:labels' in filters) {
        expect(statements.join(' ')).toContain(plan === 'index' ? 'entity_indexes' : 'custom_field_values')
      }
    })
  })
}
