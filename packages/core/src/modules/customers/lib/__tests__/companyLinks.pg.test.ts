jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import {
  countActiveLinksByType,
  mapCompanyLinkWriteError,
  wouldCreateCompanyLinkCycle,
} from '../companyLinks'
import type { CustomerCompanyLinkDependencyType } from '../../data/entities'
import { Migration20261202190419_customers } from '../../migrations/Migration20261202190419_customers'

const externalDatabaseUrl = process.env.OM_CUSTOMERS_LINKS_PG_URL
const postgres = externalDatabaseUrl || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

function toPositionalSql(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

postgres('CRM company relationship queries and indexes on PostgreSQL', () => {
  const schema = `company_links_${randomUUID().replace(/-/g, '')}`
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const otherOrganizationId = randomUUID()
  const scope = { tenantId, organizationId }
  let databaseUrl: string
  let pool: Pool
  let em: EntityManager
  let container: StartedTestContainer | undefined

  async function resolveDatabaseUrl(): Promise<string> {
    if (externalDatabaseUrl) return externalDatabaseUrl
    const { GenericContainer, Wait } = await import('testcontainers')
    container = await new GenericContainer('postgres:16-alpine')
      .withTmpFs({ '/var/lib/postgresql/data': 'rw' })
      .withEnvironment({ POSTGRES_DB: 'company_links', POSTGRES_USER: 'company_links', POSTGRES_PASSWORD: 'fixture' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    return `postgres://company_links:fixture@${container.getHost()}:${container.getMappedPort(5432)}/company_links`
  }

  async function runMigration(direction: 'up' | 'down', target: Pool = pool) {
    const statements: string[] = []
    const migration = Object.create(Migration20261202190419_customers.prototype) as Migration
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    await migration[direction]()
    for (const statement of statements) await target.query(statement)
  }

  async function insertCompany(organization = organizationId): Promise<string> {
    const id = randomUUID()
    await pool.query('insert into customer_entities (id, tenant_id, organization_id, kind) values ($1, $2, $3, $4)', [id, tenantId, organization, 'company'])
    return id
  }

  async function insertType(dependencyType: CustomerCompanyLinkDependencyType, organization = organizationId): Promise<string> {
    const id = randomUUID()
    const name = `type-${id}`
    await pool.query(
      `insert into customer_company_link_types (id, organization_id, tenant_id, name, normalized_name, dependency_type, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, now(), now())`,
      [id, organization, tenantId, name, name, dependencyType],
    )
    return id
  }

  async function insertLink(options: {
    typeId: string
    dependencyType: CustomerCompanyLinkDependencyType
    sourceId: string
    targetId: string
    organization?: string
    deleted?: boolean
  }): Promise<string> {
    const id = randomUUID()
    await pool.query(
      `insert into customer_company_links
         (id, organization_id, tenant_id, link_type_id, dependency_type, source_company_entity_id, target_company_entity_id, created_at, updated_at, deleted_at)
       values ($1, $2, $3, $4, $5, $6, $7, now(), now(), $8)`,
      [id, options.organization ?? organizationId, tenantId, options.typeId, options.dependencyType, options.sourceId, options.targetId, options.deleted ? new Date() : null],
    )
    return id
  }

  beforeAll(async () => {
    databaseUrl = await resolveDatabaseUrl()
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema ${schema}`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    await pool.query(`create table customer_entities (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null
    )`)
    await runMigration('up')
    em = {
      execute: async (sql: string, params: unknown[]) => (await pool.query(toPositionalSql(sql), params)).rows,
    } as unknown as EntityManager
  }, 120_000)

  afterAll(async () => {
    await pool?.query(`drop schema if exists ${schema} cascade`)
    await pool?.end()
    await container?.stop()
  }, 30_000)

  describe('wouldCreateCompanyLinkCycle', () => {
    it('detects a link that would close a chain of the same type', async () => {
      const typeId = await insertType('parent_child')
      const root = await insertCompany()
      const middle = await insertCompany()
      const leaf = await insertCompany()
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: root, targetId: middle })
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: middle, targetId: leaf })
      await expect(wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: leaf, childId: root })).resolves.toBe(true)
      await expect(wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: middle, childId: root })).resolves.toBe(true)
      const outsider = await insertCompany()
      await expect(wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: leaf, childId: outsider })).resolves.toBe(false)
    })

    it('ignores other types, soft-deleted rows and other organizations', async () => {
      const typeId = await insertType('parent_child')
      const otherTypeId = await insertType('parent_child')
      const first = await insertCompany()
      const second = await insertCompany()
      await insertLink({ typeId: otherTypeId, dependencyType: 'parent_child', sourceId: first, targetId: second })
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: first, targetId: second, deleted: true })
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: first, targetId: second, organization: otherOrganizationId })
      await expect(wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: second, childId: first })).resolves.toBe(false)
    })

    it('judges a direction swap without the row being updated', async () => {
      const typeId = await insertType('parent_child')
      const parent = await insertCompany()
      const child = await insertCompany()
      const linkId = await insertLink({ typeId, dependencyType: 'parent_child', sourceId: parent, targetId: child })
      await expect(wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: child, childId: parent })).resolves.toBe(true)
      await expect(
        wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: child, childId: parent, excludeLinkId: linkId }),
      ).resolves.toBe(false)
    })

    it('terminates on an already corrupted loop', async () => {
      const typeId = await insertType('parent_child')
      const first = await insertCompany()
      const second = await insertCompany()
      const third = await insertCompany()
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: first, targetId: second })
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: second, targetId: first })
      await expect(wouldCreateCompanyLinkCycle(em, scope, { linkTypeId: typeId, parentId: first, childId: third })).resolves.toBe(true)
    })
  })

  describe('partial unique indexes and checks', () => {
    it('allows one active parent per child and type, and maps the violation to parentExists', async () => {
      const typeId = await insertType('parent_child')
      const child = await insertCompany()
      const firstParent = await insertCompany()
      const secondParent = await insertCompany()
      await insertLink({ typeId, dependencyType: 'parent_child', sourceId: firstParent, targetId: child })
      const error = await captureRejection(insertLink({ typeId, dependencyType: 'parent_child', sourceId: secondParent, targetId: child }))
      expect(error).toMatchObject({ code: '23505', constraint: 'customer_company_links_single_parent_uq' })
      await expect(mapCompanyLinkWriteError(error)).resolves.toMatchObject({ status: 409, body: { code: 'company_link_parent_exists' } })
    })

    it('frees the parent slot once the active row is soft-deleted and keeps other types independent', async () => {
      const typeId = await insertType('parent_child')
      const otherTypeId = await insertType('parent_child')
      const child = await insertCompany()
      const firstParent = await insertCompany()
      const secondParent = await insertCompany()
      const linkId = await insertLink({ typeId, dependencyType: 'parent_child', sourceId: firstParent, targetId: child })
      await insertLink({ typeId: otherTypeId, dependencyType: 'parent_child', sourceId: secondParent, targetId: child })
      await pool.query('update customer_company_links set deleted_at = now() where id = $1', [linkId])
      await expect(insertLink({ typeId, dependencyType: 'parent_child', sourceId: secondParent, targetId: child })).resolves.toBeDefined()
    })

    it('does not apply the single-parent rule to equal rows', async () => {
      const typeId = await insertType('equal')
      const [low, high, higher] = [await insertCompany(), await insertCompany(), await insertCompany()].sort()
      await insertLink({ typeId, dependencyType: 'equal', sourceId: low, targetId: higher })
      await expect(insertLink({ typeId, dependencyType: 'equal', sourceId: high, targetId: higher })).resolves.toBeDefined()
    })

    it('rejects an active duplicate pair, maps it to duplicate, and allows it again after a soft delete', async () => {
      const typeId = await insertType('equal')
      const [low, high] = [await insertCompany(), await insertCompany()].sort()
      const linkId = await insertLink({ typeId, dependencyType: 'equal', sourceId: low, targetId: high })
      const error = await captureRejection(insertLink({ typeId, dependencyType: 'equal', sourceId: low, targetId: high }))
      expect(error).toMatchObject({ code: '23505', constraint: 'customer_company_links_pair_uq' })
      await expect(mapCompanyLinkWriteError(error)).resolves.toMatchObject({ status: 409, body: { code: 'company_link_duplicate' } })
      await pool.query('update customer_company_links set deleted_at = now() where id = $1', [linkId])
      await expect(insertLink({ typeId, dependencyType: 'equal', sourceId: low, targetId: high })).resolves.toBeDefined()
    })

    it('rejects a second live type with the same normalized name and maps it to duplicateName', async () => {
      const normalized = `partner-${randomUUID()}`
      const insert = () =>
        pool.query(
          `insert into customer_company_link_types (id, organization_id, tenant_id, name, normalized_name, dependency_type, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'equal', now(), now())`,
          [randomUUID(), organizationId, tenantId, 'Partner', normalized],
        )
      await insert()
      const error = await captureRejection(insert())
      expect(error).toMatchObject({ code: '23505', constraint: 'customer_company_link_types_name_uq' })
      await expect(mapCompanyLinkWriteError(error)).resolves.toMatchObject({ status: 409, body: { code: 'company_link_type_duplicate_name' } })
    })

    it('enforces the self-relation and canonical equal order checks', async () => {
      const equalTypeId = await insertType('equal')
      const parentChildTypeId = await insertType('parent_child')
      const [low, high] = [await insertCompany(), await insertCompany()].sort()
      await expect(insertLink({ typeId: parentChildTypeId, dependencyType: 'parent_child', sourceId: low, targetId: low })).rejects.toMatchObject({
        constraint: 'customer_company_links_not_self_chk',
      })
      await expect(insertLink({ typeId: equalTypeId, dependencyType: 'equal', sourceId: high, targetId: low })).rejects.toMatchObject({
        constraint: 'customer_company_links_equal_order_chk',
      })
      await expect(insertLink({ typeId: parentChildTypeId, dependencyType: 'parent_child', sourceId: high, targetId: low })).resolves.toBeDefined()
    })

    it('restricts deleting a company or type that relationship rows still reference', async () => {
      const typeId = await insertType('equal')
      const [low, high] = [await insertCompany(), await insertCompany()].sort()
      await insertLink({ typeId, dependencyType: 'equal', sourceId: low, targetId: high, deleted: true })
      await expect(pool.query('delete from customer_entities where id = $1', [low])).rejects.toThrow(
        /customer_company_links_source_company_entity_id_foreign/,
      )
      await expect(pool.query('delete from customer_company_link_types where id = $1', [typeId])).rejects.toThrow(
        /customer_company_links_link_type_id_foreign/,
      )
    })
  })

  describe('countActiveLinksByType', () => {
    it('counts only active rows per type', async () => {
      const typeId = await insertType('equal')
      const unusedTypeId = await insertType('equal')
      const [first, second, third] = [await insertCompany(), await insertCompany(), await insertCompany()].sort()
      await insertLink({ typeId, dependencyType: 'equal', sourceId: first, targetId: second })
      await insertLink({ typeId, dependencyType: 'equal', sourceId: first, targetId: third })
      await insertLink({ typeId, dependencyType: 'equal', sourceId: second, targetId: third, deleted: true })
      const counts = await countActiveLinksByType(em, tenantId, null, [typeId.toUpperCase(), unusedTypeId])
      expect(counts.get(typeId)).toBe(2)
      expect(counts.has(unusedTypeId)).toBe(false)
    })
  })
  describe('migration rollback on a populated database', () => {
    it('keeps the existing companies through up, down and up again, and accepts relationships afterwards', async () => {
      const rollbackSchema = `${schema}_rollback`
      const target = new Pool({ connectionString: databaseUrl, options: `-c search_path=${rollbackSchema}` })
      const relationTables = async () => {
        const { rows } = await target.query(
          `select table_name from information_schema.tables where table_schema = $1 and table_name like 'customer_company_link%' order by table_name`,
          [rollbackSchema],
        )
        return rows.map((row) => row.table_name)
      }
      const readCompanies = async () => (await target.query('select * from customer_entities order by id')).rows
      const relateCompanies = async () => {
        const typeId = randomUUID()
        await target.query(
          `insert into customer_company_link_types (id, organization_id, tenant_id, name, normalized_name, dependency_type, created_at, updated_at)
           values ($1, $2, $3, 'Partner', 'partner', 'equal', now(), now())`,
          [typeId, organizationId, tenantId],
        )
        await target.query(
          `insert into customer_company_links
             (id, organization_id, tenant_id, link_type_id, dependency_type, source_company_entity_id, target_company_entity_id, created_at, updated_at)
           select $1, $2, $3, $4, 'equal', min(id::text)::uuid, max(id::text)::uuid, now(), now() from customer_entities`,
          [randomUUID(), organizationId, tenantId, typeId],
        )
      }
      try {
        await target.query(`create schema ${rollbackSchema}`)
        await target.query(`create table customer_entities (
          id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null, display_name text not null
        )`)
        for (const name of ['Acme', 'Globex', 'Initech']) {
          await target.query('insert into customer_entities values ($1, $2, $3, $4, $5)', [randomUUID(), tenantId, organizationId, 'company', name])
        }
        const before = await readCompanies()
        expect(before).toHaveLength(3)

        await runMigration('up', target)
        expect(await relationTables()).toEqual(['customer_company_link_types', 'customer_company_links'])
        await relateCompanies()
        expect(await readCompanies()).toEqual(before)

        await runMigration('down', target)
        expect(await relationTables()).toEqual([])
        expect(await readCompanies()).toEqual(before)

        await runMigration('up', target)
        expect(await readCompanies()).toEqual(before)
        await relateCompanies()
        expect((await target.query('select count(*)::int as count from customer_company_links')).rows[0].count).toBe(1)
      } finally {
        await target.query(`drop schema if exists ${rollbackSchema} cascade`)
        await target.end()
      }
    })
  })
})
