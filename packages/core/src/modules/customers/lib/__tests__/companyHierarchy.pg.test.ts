import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool } from 'pg'
import {
  COMPANY_HIERARCHY_MAX_ANCESTORS,
  loadCompanyAncestorChain,
  loadCompanySubtreeHeight,
} from '../companyHierarchy'
import { Migration20261202152555_customers } from '../../migrations/Migration20261202152555_customers'

const databaseUrl = process.env.OM_CUSTOMERS_HIERARCHY_PG_URL
const postgres = databaseUrl ? describe : describe.skip

function toPositionalSql(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

postgres('CRM company hierarchy queries on PostgreSQL', () => {
  const schema = `company_hierarchy_${randomUUID().replace(/-/g, '')}`
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const otherOrganizationId = randomUUID()
  let pool: Pool
  let em: EntityManager

  async function runMigration(direction: 'up' | 'down') {
    const statements: string[] = []
    const migration = Object.create(Migration20261202152555_customers.prototype) as Migration
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    await migration[direction]()
    for (const statement of statements) await pool.query(statement)
  }

  async function insertCompany(options: { parentId?: string | null; organization?: string } = {}): Promise<string> {
    const id = randomUUID()
    const org = options.organization ?? organizationId
    await pool.query('insert into customer_entities (id, tenant_id, organization_id, kind) values ($1, $2, $3, $4)', [id, tenantId, org, 'company'])
    await pool.query(
      'insert into customer_companies (id, entity_id, tenant_id, organization_id, parent_company_id) values ($1, $2, $3, $4, $5)',
      [randomUUID(), id, tenantId, org, options.parentId ?? null],
    )
    return id
  }

  async function setParent(id: string, parentId: string | null) {
    await pool.query('update customer_companies set parent_company_id = $1 where entity_id = $2', [parentId, id])
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema ${schema}`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    await pool.query(`create table customer_entities (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null
    )`)
    await pool.query(`create table customer_companies (
      id uuid primary key, entity_id uuid not null references customer_entities (id),
      tenant_id uuid not null, organization_id uuid not null
    )`)
    await runMigration('up')
    em = {
      execute: async (sql: string, params: unknown[]) => (await pool.query(toPositionalSql(sql), params)).rows,
    } as unknown as EntityManager
  })

  afterAll(async () => {
    await pool?.query(`drop schema if exists ${schema} cascade`)
    await pool?.end()
  })

  it('walks a chain to its root, start first', async () => {
    const root = await insertCompany()
    const middle = await insertCompany({ parentId: root })
    const leaf = await insertCompany({ parentId: middle })
    await expect(loadCompanyAncestorChain(em, { tenantId, organizationId }, leaf)).resolves.toEqual({
      ids: [leaf, middle, root],
      status: 'complete',
    })
    await expect(loadCompanySubtreeHeight(em, { tenantId, organizationId }, root)).resolves.toEqual({ height: 2, cyclic: false })
    await expect(loadCompanySubtreeHeight(em, { tenantId, organizationId }, leaf)).resolves.toEqual({ height: 0, cyclic: false })
  })

  it('terminates on a corrupted loop and reports it', async () => {
    const first = await insertCompany()
    const second = await insertCompany({ parentId: first })
    await setParent(first, second)
    await expect(loadCompanyAncestorChain(em, { tenantId, organizationId }, first)).resolves.toMatchObject({ status: 'cycle' })
    await expect(loadCompanySubtreeHeight(em, { tenantId, organizationId }, first)).resolves.toMatchObject({ cyclic: true })
  })

  it('never follows a reference into another organization', async () => {
    const foreign = await insertCompany({ organization: otherOrganizationId })
    const local = await insertCompany()
    await setParent(local, foreign)
    await expect(loadCompanyAncestorChain(em, { tenantId, organizationId }, local)).resolves.toEqual({
      ids: [local],
      status: 'broken',
    })
    await expect(loadCompanySubtreeHeight(em, { tenantId, organizationId: otherOrganizationId }, foreign)).resolves.toEqual({
      height: 0,
      cyclic: false,
    })
  })

  it('bounds the walk past the maximum depth', async () => {
    let parentId: string | null = null
    let leaf = ''
    for (let level = 0; level < COMPANY_HIERARCHY_MAX_ANCESTORS + 4; level += 1) {
      leaf = await insertCompany({ parentId })
      parentId = leaf
    }
    const chain = await loadCompanyAncestorChain(em, { tenantId, organizationId }, leaf)
    expect(chain.status).toBe('too_deep')
    expect(chain.ids.length).toBeLessThanOrEqual(COMPANY_HIERARCHY_MAX_ANCESTORS + 2)
  })

  it('leads the parent index with the foreign-key column so restrict checks can use it', async () => {
    const { rows } = await pool.query(
      'select indexdef from pg_indexes where schemaname = current_schema() and indexname = $1',
      ['customer_companies_parent_company_idx'],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].indexdef).toMatch(/\(parent_company_id, tenant_id, organization_id\)/)
  })

  it('restricts deleting a company that still has a child profile', async () => {
    const parent = await insertCompany()
    await insertCompany({ parentId: parent })
    await pool.query('delete from customer_companies where entity_id = $1', [parent])
    await expect(pool.query('delete from customer_entities where id = $1', [parent])).rejects.toThrow(
      /customer_companies_parent_company_id_foreign/,
    )
  })
})
