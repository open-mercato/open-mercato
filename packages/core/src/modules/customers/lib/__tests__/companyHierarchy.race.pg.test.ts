jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (
    em: { execute: (sql: string, params: unknown[]) => Promise<Array<{ id: string }>> },
    _entity: unknown,
    where: { id: string; tenantId: string; organizationId: string },
  ) => {
    const rows = await em.execute(
      "select id from customer_entities where id = ? and kind = 'company' and tenant_id = ? and organization_id = ?",
      [where.id, where.tenantId, where.organizationId],
    )
    return rows[0] ?? null
  },
  findWithDecryption: jest.fn(),
}))

import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool, type PoolClient } from 'pg'
import {
  assertCompanyParentAssignable,
  countCompanyChildReferences,
  loadCompanyAncestorChain,
  withCompanyHierarchyLock,
} from '../companyHierarchy'
import { Migration20261202152555_customers } from '../../migrations/Migration20261202152555_customers'

const databaseUrl = process.env.OM_CUSTOMERS_HIERARCHY_PG_URL
const postgres = databaseUrl ? describe : describe.skip

const WRITE_DELAY_SECONDS = 0.5

function toPositionalSql(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

postgres('CRM company hierarchy topology writes under concurrency', () => {
  const schema = `company_hierarchy_race_${randomUUID().replace(/-/g, '')}`
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const scope = { tenantId, organizationId }
  let pool: Pool
  let em: EntityManager

  function clientEm(client: PoolClient): EntityManager {
    return {
      execute: async (sql: string, params: unknown[] = []) => (await client.query(toPositionalSql(sql), params)).rows,
      count: async (_entity: unknown, where: { parentCompanyId: string; tenantId: string; organizationId: string }) => {
        const { rows } = await client.query(
          'select count(*)::int as total from customer_companies where parent_company_id = $1 and tenant_id = $2 and organization_id = $3',
          [where.parentCompanyId, where.tenantId, where.organizationId],
        )
        return rows[0].total as number
      },
    } as unknown as EntityManager
  }

  function poolEm(): EntityManager {
    const facade: Record<string, unknown> = {
      execute: async (sql: string, params: unknown[] = []) => (await pool.query(toPositionalSql(sql), params)).rows,
      transactional: async <T>(fn: (txEm: EntityManager) => Promise<T>): Promise<T> => {
        const client = await pool.connect()
        try {
          await client.query('begin')
          const value = await fn(clientEm(client))
          await client.query('commit')
          return value
        } catch (error) {
          await client.query('rollback').catch(() => undefined)
          throw error
        } finally {
          client.release()
        }
      },
    }
    facade.fork = () => facade
    return facade as unknown as EntityManager
  }

  async function runMigration() {
    const statements: string[] = []
    const migration = Object.create(Migration20261202152555_customers.prototype) as Migration
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    await migration.up()
    for (const statement of statements) await pool.query(statement)
  }

  async function insertCompany(parentId: string | null = null): Promise<string> {
    const id = randomUUID()
    await pool.query('insert into customer_entities (id, tenant_id, organization_id, kind) values ($1, $2, $3, $4)', [id, tenantId, organizationId, 'company'])
    await pool.query(
      'insert into customer_companies (id, entity_id, tenant_id, organization_id, parent_company_id) values ($1, $2, $3, $4, $5)',
      [randomUUID(), id, tenantId, organizationId, parentId],
    )
    return id
  }

  async function readParent(id: string): Promise<string | null> {
    const { rows } = await pool.query('select parent_company_id from customer_companies where entity_id = $1', [id])
    return rows[0]?.parent_company_id ?? null
  }

  async function exists(id: string): Promise<boolean> {
    const { rows } = await pool.query('select 1 from customer_entities where id = $1', [id])
    return rows.length > 0
  }

  async function attach(txEm: EntityManager, companyId: string, parentId: string) {
    await assertCompanyParentAssignable(txEm, scope, companyId, parentId)
    await txEm.execute('select pg_sleep(?)', [WRITE_DELAY_SECONDS])
    await txEm.execute('update customer_companies set parent_company_id = ? where entity_id = ?', [parentId, companyId])
  }

  async function deleteCompany(txEm: EntityManager, companyId: string) {
    const children = await countCompanyChildReferences(txEm, scope, companyId)
    if (children > 0) throw new Error('[internal] company has children')
    await txEm.execute('select pg_sleep(?)', [WRITE_DELAY_SECONDS])
    await txEm.execute('delete from customer_companies where entity_id = ?', [companyId])
    await txEm.execute('delete from customer_entities where id = ?', [companyId])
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
    await runMigration()
    em = poolEm()
  })

  afterAll(async () => {
    await pool?.query(`drop schema if exists ${schema} cascade`)
    await pool?.end()
  })

  it('lets two unlocked reciprocal moves form a cycle (control)', async () => {
    const first = await insertCompany()
    const second = await insertCompany()
    const results = await Promise.allSettled([
      em.transactional((txEm) => attach(txEm, first, second)),
      em.transactional((txEm) => attach(txEm, second, first)),
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
    await expect(loadCompanyAncestorChain(em, scope, first)).resolves.toMatchObject({ status: 'cycle' })
  })

  it('commits exactly one of two reciprocal moves under the hierarchy lock', async () => {
    const first = await insertCompany()
    const second = await insertCompany()
    const results = await Promise.allSettled([
      withCompanyHierarchyLock(em, scope, (txEm) => attach(txEm, first, second)),
      withCompanyHierarchyLock(em, scope, (txEm) => attach(txEm, second, first)),
    ])
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ status: 409, body: { code: 'company_hierarchy_conflict' } })
    const parents = [await readParent(first), await readParent(second)]
    expect(parents.filter(Boolean)).toHaveLength(1)
    await expect(loadCompanyAncestorChain(em, scope, first)).resolves.toMatchObject({ status: 'complete' })
    await expect(loadCompanyAncestorChain(em, scope, second)).resolves.toMatchObject({ status: 'complete' })
  })

  it('never strands a child when an attach races a parent delete under the lock', async () => {
    const parent = await insertCompany()
    const child = await insertCompany()
    const results = await Promise.allSettled([
      withCompanyHierarchyLock(em, scope, (txEm) => attach(txEm, child, parent)),
      withCompanyHierarchyLock(em, scope, (txEm) => deleteCompany(txEm, parent)),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const [attachResult, deleteResult] = results
    if (attachResult.status === 'fulfilled') {
      expect(await exists(parent)).toBe(true)
      expect(await readParent(child)).toBe(parent)
      expect(deleteResult.status).toBe('rejected')
    } else {
      expect(attachResult.reason).toMatchObject({ status: 404 })
      expect(await exists(parent)).toBe(false)
      expect(await readParent(child)).toBeNull()
    }
  })
})
