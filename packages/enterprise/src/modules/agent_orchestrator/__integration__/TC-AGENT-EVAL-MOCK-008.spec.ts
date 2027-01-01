import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { Migration20261231120000_eval_case_mocks } from '../migrations/Migration20261231120000_eval_case_mocks'

test('TC-AGENT-EVAL-MOCK-008: migration upgrades existing maps repeatedly and rolls back only its columns', async () => {
  const schema = `eval_mock_${randomUUID().replaceAll('-', '')}`
  const tenantId = randomUUID()
  const caseId = randomUUID()
  const migration = Object.create(Migration20261231120000_eval_case_mocks.prototype) as Migration20261231120000_eval_case_mocks
  const statements: string[] = []
  Object.assign(migration, { addSql: (sql: string) => statements.push(sql) })

  await withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query(`create schema "${schema}"`)
      await client.query(`set local search_path to "${schema}", pg_catalog`)
      await client.query('create table agent_eval_cases (id uuid primary key, name text)')
      await client.query(`create table encryption_maps (
        id uuid primary key,
        entity_id text not null,
        tenant_id uuid,
        organization_id uuid,
        fields_json jsonb,
        is_active boolean not null default true,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        deleted_at timestamptz
      )`)
      await client.query('insert into agent_eval_cases (id, name) values ($1, $2)', [caseId, 'existing case'])
      await client.query(
        `insert into encryption_maps (id, entity_id, tenant_id, fields_json)
         values ($1, $2, $3, $4::jsonb)`,
        [randomUUID(), 'agent_orchestrator:agent_eval_case', tenantId, JSON.stringify([{ field: 'input' }])],
      )

      migration.up()
      for (const statement of statements) await client.query(statement)
      const readCase = () => client.query<{ id: string; name: string; mocks: unknown; mock_count: number }>('select * from agent_eval_cases')
      expect((await readCase()).rows).toEqual([{ id: caseId, name: 'existing case', mocks: null, mock_count: 0 }])
      const readMap = () => client.query<{ fields_json: Array<{ field: string }> }>('select fields_json from encryption_maps')
      expect((await readMap()).rows).toEqual([{ fields_json: [{ field: 'input' }, { field: 'mocks' }] }])

      const mocks = { tools: [{ id: 'tool#0', tool: 'tool', match: 'any', output: 1, required: false }] }
      await client.query('update agent_eval_cases set mocks = $1::jsonb, mock_count = 1', [JSON.stringify(mocks)])
      for (const statement of statements) await client.query(statement)
      expect((await readCase()).rows).toEqual([{ id: caseId, name: 'existing case', mocks, mock_count: 1 }])
      expect((await readMap()).rows).toEqual([{ fields_json: [{ field: 'input' }, { field: 'mocks' }] }])

      statements.length = 0
      migration.down()
      for (const statement of statements) await client.query(statement)
      expect((await client.query('select * from agent_eval_cases')).rows).toEqual([{ id: caseId, name: 'existing case' }])
      expect((await readMap()).rows).toEqual([{ fields_json: [{ field: 'input' }, { field: 'mocks' }] }])
    } finally {
      await client.query('rollback')
    }
  })
})
