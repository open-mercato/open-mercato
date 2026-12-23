import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { Client } from 'pg'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { createRecordAccessFixture, RECORD_ACCESS_FIXTURE_MASK, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { resolveStatementTable } from '@open-mercato/shared/lib/db/requestCost'
import { CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { EntityIndexRow, EntityIndexCoverage } from '@open-mercato/core/modules/query_index/data/entities'
import { HybridQueryEngine } from '@open-mercato/core/modules/query_index/lib/engine'
import * as customerEntities from '../../data/entities'
import { GET as getPeople } from '../people/route'
import { GET as getCompanies } from '../companies/route'
import { GET as getDeals } from '../deals/route'

const mockResolve = jest.fn()
const mockActor = {
  sub: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  orgId: '33333333-3333-4333-8333-333333333333',
  roles: ['admin'],
}

const mockOrganizationIds = [mockActor.orgId]

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => ({ resolve: mockResolve }) }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => mockActor, getAuthFromCookies: async () => mockActor }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: mockActor.orgId, filterIds: mockOrganizationIds, allowedIds: mockOrganizationIds, tenantId: mockActor.tenantId }),
}))

const resources = [
  { name: 'people', handler: getPeople, entity: 'customers:customer_entity', kind: 'person', prefix: 1, field: 'primary_email' },
  { name: 'companies', handler: getCompanies, entity: 'customers:customer_entity', kind: 'company', prefix: 2, field: 'primary_email' },
  { name: 'deals', handler: getDeals, entity: 'customers:customer_deal', kind: null, prefix: 3, field: 'title' },
] as const
const fixtureCount = 108
const includedCount = 105
const pageSize = 50
const ciphertext = 'QUFBQUFBQUFBQUFB:QUFB:QUFBQUFBQUFBQUFBQQ==:v1'
const fixedTime = new Date('2026-01-01T00:00:00.000Z')
const postgresSuite = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const fixtureId = (prefix: number, index: number) => `44444444-4444-4444-8444-${String(prefix).padStart(2, '0')}${String(index).padStart(10, '0')}`
type Measurement = { resource: string; scenario: string; page: number; total: number; ids: string[]; samples: Array<{ statements: number; byTable: Record<string, number> }> }

postgresSuite('CRM advanced-filter request SQL measurements (#12231)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let requestStatements: string[] | null = null
  const measurements: Measurement[] = []
  const originalQuery = Client.prototype.query
  const encryption = { getEncryptedFieldNames: async (entity: string) => entity === 'customers:customer_entity' ? ['primary_email'] : entity === 'customers:customer_deal' ? ['title'] : [] }

  beforeAll(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'yes', ENABLE_CRUD_API_CACHE: 'false' })
    jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      const input = args[0]
      const statement = typeof input === 'string' ? input : input && typeof input === 'object' && 'text' in input ? input.text : null
      if (typeof statement === 'string') requestStatements?.push(statement)
      return Reflect.apply(originalQuery, this, args)
    } as typeof originalQuery)
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:17-alpine')
      .withEnvironment({ POSTGRES_DB: 'crm_measurement', POSTGRES_USER: 'crm_measurement', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [...Object.values(customerEntities), CustomEntity, CustomFieldDef, CustomFieldValue, EncryptionMap, EntityIndexRow, EntityIndexCoverage],
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'crm_measurement', user: 'crm_measurement', password,
    })
    await orm.schema.create()
    const em = orm.em.fork()
    const database = em.getKysely()
    await database.schema.createTable('search_tokens')
      .addColumn('entity_type', 'text').addColumn('entity_id', 'text').addColumn('field', 'text')
      .addColumn('token_hash', 'text').addColumn('tenant_id', 'uuid').addColumn('organization_id', 'uuid').execute()
    const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
    for (const resource of resources) {
      for (let index = 0; index < fixtureCount; index += 1) {
        const id = fixtureId(resource.prefix, index)
        const timestamps = { createdAt: new Date(fixedTime.getTime() + index * 1000), updatedAt: fixedTime }
        if (resource.kind) {
          const entity = em.create(customerEntities.CustomerEntity, { id, ...scope, ...timestamps, kind: resource.kind, displayName: `Fixture ${index}`, status: 'open', primaryEmail: ciphertext })
          if (resource.kind === 'person') em.create(customerEntities.CustomerPersonProfile, { id: fixtureId(4, index), ...scope, ...timestamps, entity })
          else em.create(customerEntities.CustomerCompanyProfile, { id: fixtureId(5, index), ...scope, ...timestamps, entity })
        } else {
          em.create(customerEntities.CustomerDeal, { id, ...scope, ...timestamps, title: ciphertext, status: 'open' })
        }
        em.create(EntityIndexRow, { id: fixtureId(resource.prefix + 5, index), ...scope, ...timestamps, entityType: resource.entity, entityId: id, doc: {} }, { partial: true })
        if (index === includedCount + 1) continue
        const tokenScope = index === includedCount + 2 ? { ...scope, organizationId: '55555555-5555-4555-8555-555555555555' } : scope
        const term = index === includedCount ? 'Daniel' : 'Omega'
        for (const hash of tokenizeText(term, resolveSearchConfig()).hashes) {
          await database.insertInto('search_tokens').values({ entity_type: resource.entity, entity_id: id, field: resource.field, token_hash: hash, tenant_id: tokenScope.tenantId, organization_id: tokenScope.organizationId }).execute()
        }
      }
    }
    for (const [entityType, count] of [['customers:customer_entity', fixtureCount * 2], ['customers:customer_deal', fixtureCount]] as const) {
      em.create(EntityIndexCoverage, { id: randomUUID(), ...scope, entityType, baseCount: count, indexedCount: count }, { partial: true })
    }
    await em.flush()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  })

  function configureEngine(mode: 'basic' | 'hybrid', access?: RecordAccessFixture) {
    if (!orm) throw new Error('[internal] measurement database was not initialized')
    const em = orm.em.fork()
    const queryHook = () => access?.queryHook
    const fieldHook = () => access?.fieldHook
    const basic = new BasicQueryEngine(em, () => em.getKysely(), () => encryption, queryHook, fieldHook)
    const engine = mode === 'basic' ? basic : new HybridQueryEngine(
      em, basic, undefined, undefined, () => encryption, undefined, queryHook, fieldHook,
    )
    mockResolve.mockImplementation((name: string) => {
      if (name === 'em') return em
      if (name === 'queryEngine') return engine
      if (name === 'tenantEncryptionService') return encryption
      if (name === 'accessScopeQueryHook') return queryHook() ?? null
      if (name === 'accessScopeFieldHook') return fieldHook() ?? null
      if (name === 'rbacService') return { userHasAllFeatures: async () => true }
      throw new Error(`[internal] unregistered measurement dependency: ${name}`)
    })
    return em
  }

  test.each(resources)('$name: preserves paginated contents and measures actual SQL', async (resource) => {
    const em = configureEngine('hybrid')
    for (const scenario of ['ordinary', 'encrypted-exclusion']) {
      const total = scenario === 'ordinary' ? fixtureCount : includedCount
      for (const page of [1, 2, 3, 4]) {
        const field = scenario === 'ordinary' ? 'status' : resource.field
        const operator = scenario === 'ordinary' ? 'is' : 'does_not_contain'
        const value = scenario === 'ordinary' ? 'open' : 'Daniel'
        const query = new URLSearchParams(serializeTree(makeRuleTree({ field, operator, value })))
        query.set('page', String(page))
        query.set('pageSize', String(pageSize))
        query.set('sortField', 'createdAt')
        query.set('sortDir', 'asc')
        const expected = Array.from({ length: total }, (_, index) => fixtureId(resource.prefix, index)).slice((page - 1) * pageSize, page * pageSize)
        const measurement: Measurement = { resource: resource.name, scenario, page, total, ids: expected, samples: [] }
        for (let attempt = 0; attempt < 4; attempt += 1) {
          em.clear()
          requestStatements = []
          let response: Response
          let statements: string[]
          try {
            response = await resource.handler(new Request(`http://localhost/api/customers/${resource.name}?${query}`))
            statements = requestStatements
          } finally {
            requestStatements = null
          }
          expect(response.status).toBe(200)
          const payload = await response.json() as { items: Array<{ id: string }>; total: number }
          expect(payload.total).toBe(total)
          expect(payload.items.map((item) => item.id)).toEqual(expected)
          expect(statements.length).toBeGreaterThan(0)
          if (attempt === 0) continue
          const byTable: Record<string, number> = {}
          for (const statement of statements) {
            const table = resolveStatementTable(statement)
            byTable[table] = (byTable[table] ?? 0) + 1
          }
          measurement.samples.push({ statements: statements.length, byTable })
        }
        measurements.push(measurement)
      }
    }
    if (process.env.OM_CRM_SQL_REPORT) writeFileSync(process.env.OM_CRM_SQL_REPORT, JSON.stringify({ fixtureCount, includedCount, pageSize, measurements }, null, 2) + '\n')
  })

  test.each(['basic', 'hybrid'] as const)('%s engine scopes profile filters before pagination across organizations', async (mode) => {
    const access = createRecordAccessFixture({ decisions: { 'customers:customer_entity': { kind: 'unrestricted' } } })
    const em = configureEngine(mode, access)
    const scope = { tenantId: mockActor.tenantId, organizationId: mockActor.orgId }
    const otherOrg = randomUUID()
    const status = randomUUID()
    const parent = em.create(customerEntities.CustomerEntity, {
      ...scope, kind: 'company', displayName: 'Former parent', deletedAt: fixedTime,
    })
    const secondParent = em.create(customerEntities.CustomerEntity, {
      ...scope, organizationId: otherOrg, kind: 'company', displayName: 'Second parent',
    })
    await em.flush()
    const createCompany = (name: string, organizationId: string, domain: string, ownerOrg = scope.organizationId) => {
      const entity = em.create(customerEntities.CustomerEntity, { ...scope, id: randomUUID(), kind: 'company', displayName: name, status, organizationId: ownerOrg })
      em.create(customerEntities.CustomerCompanyProfile, {
        ...scope, organizationId, entity, domain, taxId: 'DE001234567', parentCompanyId: ownerOrg === otherOrg ? secondParent.id : parent.id,
      })
      return entity.id
    }
    const second = createCompany('Second valid', otherOrg, 'match.example', otherOrg)
    const valid = createCompany('In scope', scope.organizationId, 'match.example')
    const invalid = createCompany('Mismatched', otherOrg, 'match.example')
    const other = createCompany('Unrelated', scope.organizationId, 'other.example')
    await em.flush()
    mockOrganizationIds.push(otherOrg)
    try {
      const matching = async (filters: Record<string, string>, expected: string[], total = expected.length) => {
        em.clear()
        const query = new URLSearchParams({ status, ...filters })
        const response = await getCompanies(new Request(`http://localhost/api/customers/companies?${query}`))
        expect(response.status).toBe(200)
        const payload = await response.json() as { items: Array<{ id: string; domain?: string; tax_id?: string; parent_company_id: string | null }>; total: number }
        expect(payload.total).toBe(total)
        expect(payload.items.map((row) => row.id).sort()).toEqual([...expected].sort())
        return payload.items
      }
      const exportCompanies = async (filters: Record<string, string>, exportScope: 'view' | 'full' = 'view') => {
        em.clear()
        const query = new URLSearchParams({ status, ...filters, format: 'csv', exportScope })
        const response = await getCompanies(new Request(`http://localhost/api/customers/companies?${query}`))
        expect(response.status).toBe(200)
        return response.text()
      }
      const direct = { parentCompanyId: parent.id }
      const parentRule = makeRuleTree({ field: 'company_hierarchy.parent_company_id', operator: 'equals', value: parent.id })
      const domainRule = makeRuleTree({ field: 'company_profile.domain', operator: 'equals', value: 'match.example' })
      const empty = makeRuleTree({ field: 'company_hierarchy.parent_company_id', operator: 'is_empty', value: null })
      const visible = await matching(direct, [valid, other])
      expect(visible.find((row) => row.id === valid)).toMatchObject({ domain: 'match.example', tax_id: 'DE001234567', parent_company_id: parent.id })
      const visibleExport = await exportCompanies(direct)
      expect(visibleExport).toContain('match.example')
      expect(visibleExport).toContain('DE001234567')
      expect(visibleExport).toContain(parent.id)
      expect(visibleExport).not.toContain('Second valid')
      expect(visibleExport.split(/\r?\n/, 1)[0]).toMatch(/Tax Id.*Parent Company Id/)
      await matching({ ...direct, id: invalid.toUpperCase() }, [])
      await matching(serializeTree(parentRule), [valid, other])
      await matching(serializeTree(domainRule), [valid, second])
      await matching({ ...serializeTree(domainRule), page: '2', pageSize: '1', sortField: 'name', sortDir: 'asc' }, [second], 2)
      await matching(serializeTree(empty), [invalid])
      await matching({ ...direct, ...serializeTree(empty) }, [])
      domainRule.root.combinator = 'or'
      domainRule.root.children.push(...makeRuleTree({ field: 'display_name', operator: 'equals', value: 'Mismatched' }).root.children)
      await matching(serializeTree(domainRule), [valid, invalid, second])

      const absent = serializeTree(makeRuleTree({ field: 'company_profile.domain', operator: 'is_empty', value: null }))
      access.setDecision('customers:customer_company_profile', { kind: 'deny', reason: 'fixture' })
      const emptyParent = serializeTree(empty)
      const hidden = await matching(emptyParent, [valid, invalid, second, other])
      for (const row of hidden) {
        expect(row.parent_company_id).toBeNull()
        expect(row.domain).toBeUndefined()
        expect(row.tax_id).toBeUndefined()
      }
      const hiddenExport = await exportCompanies(emptyParent)
      expect(hiddenExport).toContain('In scope')
      expect(hiddenExport).not.toContain('match.example')
      expect(hiddenExport).not.toContain('DE001234567')
      expect(hiddenExport).not.toContain(parent.id)
      await matching(absent, [valid, invalid, second, other])
      await matching({ ...direct, ...serializeTree(empty) }, [])
      await matching(direct, [])
      await matching(serializeTree(parentRule), [])
      access.setDecision('customers:customer_company_profile', {
        kind: 'terms', terms: [{ op: 'eq', column: 'organization_id', value: otherOrg }], fingerprint: otherOrg,
      })
      access.setFieldLevels('customers:customer_company_profile', { id: 'hidden', entity_id: 'hidden', domain: 'masked', tax_id: 'hidden' })
      const restricted = await matching({}, [valid, invalid, second, other])
      const allowed = restricted.find((row) => row.id === second)
      expect(allowed).toMatchObject({ domain: RECORD_ACCESS_FIXTURE_MASK, parent_company_id: secondParent.id })
      expect(allowed).not.toHaveProperty('tax_id')
      for (const row of restricted.filter((item) => item.id !== second)) {
        expect(row.parent_company_id).toBeNull()
        expect(row.domain).toBeUndefined()
      }
      const restrictedExport = await exportCompanies({}, 'full')
      const childRow = restrictedExport.split(/\r?\n/).find((row) => row.includes(second))
      expect(childRow).toContain(secondParent.id)
      expect(childRow).toContain(RECORD_ACCESS_FIXTURE_MASK)
      expect(restrictedExport).not.toContain(parent.id)
      expect(restrictedExport).not.toContain('match.example')
      expect(restrictedExport).not.toContain('DE001234567')
      const expectDenied = async (filters: Record<string, string>) => {
        const query = new URLSearchParams({ status, ...filters })
        const response = await getCompanies(new Request(`http://localhost/api/customers/companies?${query}`))
        expect(response.status).toBe(403)
      }
      await expectDenied(absent)
      await expectDenied(serializeTree(domainRule))
      access.setFieldLevels('customers:customer_company_profile', { parent_company_id: 'masked' })
      const maskedParent = await matching({ id: second }, [second])
      expect(maskedParent[0].parent_company_id).toBeNull()
      access.setFieldLevels('customers:customer_company_profile', { parent_company_id: 'hidden' })
      const hiddenParent = await matching({ id: second }, [second])
      expect(hiddenParent[0]).not.toHaveProperty('parent_company_id')
      await expectDenied(direct)
      await expectDenied(emptyParent)
      access.setFieldLevels('customers:customer_entity', { 'company_profile.domain': 'hidden' })
      await expectDenied(absent)
    } finally {
      mockOrganizationIds.pop()
    }
  })
})
