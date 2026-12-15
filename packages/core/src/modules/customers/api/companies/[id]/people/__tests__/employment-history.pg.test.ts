/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import * as encryptedReads from '@open-mercato/shared/lib/encryption/find'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import * as entities from '../../../../../data/entities'
import '../../../../../commands/personCompanyLinks'
import { POST as end } from '../../../../people/[id]/companies/[linkId]/end/route'
import { GET as history } from '../route'

const mockActor = { sub: randomUUID(), tenantId: randomUUID(), orgId: randomUUID() }
const mockResolve = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: mockResolve, hasRegistration: () => false }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => mockActor }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: mockActor.orgId, filterIds: [mockActor.orgId], allowedIds: [mockActor.orgId], tenantId: mockActor.tenantId,
  }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
describeWithPostgres('scoped employment history on disposable PostgreSQL', () => {
  let postgres: StartedTestContainer
  let orm: MikroORM
  const sql: string[] = []
  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: password })
      .withExposedPorts(5432).withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2)).start()
    orm = await MikroORM.init({
      entities: Object.values(entities), host: postgres.getHost(), port: postgres.getMappedPort(5432),
      dbName: 'postgres', user: 'postgres', password, debug: ['query'], logger: (statement) => { sql.push(statement) },
    })
    await orm.schema.create()
    mockResolve.mockImplementation((name: string) => {
      if (name === 'em') return orm.em.fork()
      if (name === 'rbacService') return { getGrantedFeatures: async () => ['customers.*'] }
      if (name === 'commandBus') return {
        execute: async (id: string, { input, ctx }: { input: unknown; ctx: CommandRuntimeContext }) => ({
          result: await commandRegistry.get(id)!.execute(input, ctx),
        }),
      }
      return null
    })
  }, 120_000)
  afterAll(async () => {
    try { await orm?.close(true) } finally { await postgres?.stop({ timeout: 0 }) }
  }, 90_000)

  async function fixture(tenantId: string, organizationId: string, displayName: string) {
    const em = orm.em.fork()
    const scope = { tenantId, organizationId }
    const company = em.create(entities.CustomerEntity, { ...scope, kind: 'company', displayName: randomUUID() })
    em.create(entities.CustomerCompanyProfile, { ...scope, entity: company })
    const person = em.create(entities.CustomerEntity, { ...scope, kind: 'person', displayName })
    em.create(entities.CustomerPersonProfile, { ...scope, entity: person, company })
    em.create(entities.CustomerPersonCompanyLink, { ...scope, person, company, employmentStatus: 'active', isPrimary: true })
    await em.flush()
    return { company, person, scope }
  }

  function read(companyId: string, query = 'sort=recent&pageSize=1') {
    return history(new Request(`http://fixture.invalid/?employmentStatus=ended&${query}`), { params: { id: companyId } })
  }

  function depart(personId: string, companyId: string) {
    return end(new Request('http://fixture.invalid/', { method: 'POST', body: JSON.stringify({ endedOn: '2024-01-01' }) }), {
      params: { id: personId, linkId: companyId },
    })
  }

  async function missing(response: Response) {
    expect(response.status).toBe(404)
    return response.json()
  }

  it('returns generic missing results for denied fixture scopes and preserves links and primary profiles', async () => {
    const own = await fixture(mockActor.tenantId, mockActor.orgId, 'Own')
    const otherOrg = await fixture(mockActor.tenantId, randomUUID(), 'Other org')
    const otherTenant = await fixture(randomUUID(), randomUUID(), 'Other tenant')
    const state = async () => {
      const connection = orm.em.getConnection()
      return [
        await connection.execute('select * from customer_person_company_links order by id'),
        await connection.execute('select * from customer_people order by id'),
      ]
    }
    const before = await state()
    const activeOnly = await read(own.company.id)
    expect(activeOnly.status).toBe(200)
    expect(await activeOnly.json()).toMatchObject({ total: 0, items: [] })
    const missingCompany = await missing(await read(randomUUID()))
    const missingPerson = await missing(await depart(randomUUID(), own.company.id))
    const missingAssociationCompany = await missing(await depart(own.person.id, randomUUID()))
    for (const foreign of [otherOrg, otherTenant]) {
      expect(await missing(await read(foreign.company.id))).toEqual(missingCompany)
      expect(await missing(await depart(foreign.person.id, own.company.id))).toEqual(missingPerson)
      expect(await missing(await depart(own.person.id, foreign.company.id))).toEqual(missingAssociationCompany)
    }
    expect(await state()).toEqual(before)
  })

  it('measures SQL and paginates equal dates by name, including the displayed ID fallback', async () => {
    const { scope, company } = await fixture(mockActor.tenantId, mockActor.orgId, 'Active')
    const em = orm.em.fork()
    const former = ['zoe', 'Ada', '', 'alpha', 'Zulu'].map((displayName) => {
      const person = em.create(entities.CustomerEntity, { ...scope, kind: 'person', displayName })
      em.create(entities.CustomerPersonCompanyLink, { ...scope, person, company: company.id, employmentStatus: 'ended', employmentEndedOn: '2024-02-01' })
      return person
    })
    await em.flush()
    const measured = async (query: string) => {
      sql.length = 0
      const response = await read(company.id, query)
      expect(response.status).toBe(200)
      const statements = sql.length
      return { statements, body: await response.json() }
    }
    const alphabetical = former.map((person) => person.displayName || person.id).sort((a, b) => a.localeCompare(b))
    const first = await measured('sort=recent&pageSize=1&page=1')
    const second = await measured('sort=recent&pageSize=1&page=2')
    const unnamed = await measured(`sort=name-asc&pageSize=1&search=${former[2].id.slice(0, 12)}`)
    expect(first.body).toMatchObject({ total: 5, items: [{ displayName: alphabetical[0] }] })
    expect(second.body).toMatchObject({ total: 5, items: [{ displayName: alphabetical[1] }] })
    expect(unnamed.body).toMatchObject({ total: 1, items: [{ id: former[2].id, displayName: former[2].id }] })
    const byName = await measured('sort=name-asc&pageSize=10')
    const expectedNames = former.map((person) => person.displayName || person.id)
      .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
    expect(byName.body.items.map((row: { displayName: string }) => row.displayName)).toEqual(expectedNames)
    expect({ first: first.statements, second: second.statements, search: unnamed.statements }).toEqual({ first: 7, second: 8, search: 5 })
  })

  it.each([401, 1601])('reads each name once before hydration across %i tied departures', async (size) => {
    const { scope, company } = await fixture(mockActor.tenantId, mockActor.orgId, 'Active')
    const em = orm.em.fork()
    const names = Array.from({ length: size }, (_, index) => `Former ${String((index * 97) % size).padStart(4, '0')}`)
    for (const displayName of names) {
      const person = em.create(entities.CustomerEntity, { ...scope, kind: 'person', displayName })
      em.create(entities.CustomerPersonCompanyLink, {
        ...scope, person, company: company.id, employmentStatus: 'ended', employmentEndedOn: '2024-02-01',
      })
    }
    await em.flush()
    const sorted = [...names].sort((left, right) => left.localeCompare(right))
    const deepPage = Math.ceil(size / 24)
    const start = (deepPage - 1) * 10
    const totalPages = Math.ceil(size / 10)
    const reads = jest.spyOn(encryptedReads, 'findWithDecryption')
    try {
      for (const { sort, expected, page, requested = page, search = '' } of [
        { sort: 'name-asc', expected: sorted.slice(start, start + 10), page: deepPage },
        { sort: 'recent', expected: sorted.slice(start, start + 10), page: deepPage },
        { sort: 'name-desc', search: 'former', expected: [...sorted].reverse().slice(start, start + 10), page: deepPage },
        { sort: 'recent', expected: sorted.slice(-1), page: totalPages, requested: 999999 },
      ]) {
        reads.mockClear()
        sql.length = 0
        const response = await read(company.id, `sort=${sort}&search=${search}&page=${requested}&pageSize=10`)
        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body).toMatchObject({ total: size, page, totalPages })
        expect(body.items.map((row: { displayName: string }) => row.displayName)).toEqual(expected)
        const batches = await Promise.all(reads.mock.results.map((result) => result.value))
        const dateRows = sort === 'recent' ? expected.length : 0
        expect(batches.reduce((count, batch) => count + batch.length, 0)).toBe(size + dateRows + expected.length)
        expect(sql.length).toBe(Math.ceil(size / 100) + (sort === 'recent' ? 7 : 4))
      }
    } finally {
      reads.mockRestore()
    }
  }, 60_000)
})
