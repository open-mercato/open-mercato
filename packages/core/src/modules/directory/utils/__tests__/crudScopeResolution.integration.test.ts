/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { asFunction, asValue, createContainer, type AwilixContainer } from 'awilix'
import { MikroORM } from '@mikro-orm/core'
import { Entity, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import * as authEntities from '../../../auth/data/entities'
import { Session, User, UserAcl } from '../../../auth/data/entities'
import { RbacService } from '../../../auth/services/rbacService'
import { Organization, Tenant } from '../../data/entities'

let mockContainer: AwilixContainer
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

@Entity({ tableName: 'crud_scope_boundary_fixtures' })
class ScopeFixture {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ type: 'uuid' })
  tenantId!: string

  @Property({ type: 'uuid' })
  organizationId!: string

  @Property({ type: 'text' })
  title!: string

  @Property({ type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ type: Date, nullable: true })
  deletedAt: Date | null = null
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('authenticated CRUD fails closed on a real directory lookup failure', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>
  let token: string
  let userId: string
  let tenantId: string
  let organizationId: string
  let otherOrganizationId: string
  let recordId: string
  const queries: string[] = []
  const previousSecret = process.env.JWT_SECRET
  const route = makeCrudRoute({
    metadata: { GET: { requireAuth: true }, POST: { requireAuth: true }, PUT: { requireAuth: true }, DELETE: { requireAuth: true } },
    orm: { entity: ScopeFixture },
    list: { schema: z.object({}), disableListCache: true },
    create: { schema: z.object({ title: z.string() }), mapToEntity: (input) => ({ title: input.title }) },
    update: {
      schema: z.object({ id: z.string().uuid(), title: z.string() }),
      applyToEntity: (entity: ScopeFixture, input) => { entity.title = input.title },
    },
    del: { idFrom: 'query', softDelete: true },
  })

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'crud_scope', POSTGRES_USER: 'crud_scope', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver, host: postgres.getHost(), port: postgres.getMappedPort(5432),
      dbName: 'crud_scope', user: 'crud_scope', password,
      entities: [...Object.values(authEntities), Tenant, Organization, ScopeFixture],
      debug: true, logger: (message) => { queries.push(message) },
    })
    await orm.schema.create()
    process.env.JWT_SECRET = randomUUID()
    const em = orm.em.fork()
    const tenant = em.create(Tenant, { id: randomUUID(), name: 'Scope boundary' })
    const organization = em.create(Organization, { id: randomUUID(), tenant, name: 'Home' })
    const otherOrganization = em.create(Organization, { id: randomUUID(), tenant, name: 'Other' })
    const user = em.create(User, { id: randomUUID(), tenantId: tenant.id, organizationId: organization.id, email: `${randomUUID()}@example.test` })
    const session = em.create(Session, { id: randomUUID(), user, token: randomUUID(), expiresAt: new Date(Date.now() + 600_000) })
    em.create(UserAcl, { user, tenantId: tenant.id, organizationId: organization.id, featuresJson: [], organizationsJson: [organization.id, otherOrganization.id] })
    const record = em.create(ScopeFixture, { tenantId: tenant.id, organizationId: organization.id, title: 'Home' })
    em.create(ScopeFixture, { tenantId: tenant.id, organizationId: otherOrganization.id, title: 'Other' })
    await em.flush()
    userId = user.id
    tenantId = tenant.id
    organizationId = organization.id
    otherOrganizationId = otherOrganization.id
    recordId = record.id
    token = signJwt({ sub: user.id, sid: session.id, tenantId, orgId: organizationId, roles: [] })
  }, 120_000)

  beforeEach(() => {
    const em = orm.em.fork()
    mockContainer = createContainer()
    mockContainer.register({ em: asValue(em), rbacService: asValue(new RbacService(em)) })
    mockContainer.register('dataEngine', asValue(new DefaultDataEngine(em, mockContainer)))
  })

  afterEach(async () => { await mockContainer?.dispose() })

  afterAll(async () => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = previousSecret
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', selectedOrganizationId = organizationId): Request {
    return new Request(`http://scope.test/api/scope-boundary?id=${recordId}`, {
      method, headers: { authorization: `Bearer ${token}`, cookie: `om_selected_org=${selectedOrganizationId}`, 'content-type': 'application/json' },
      ...(method === 'POST' || method === 'PUT' ? { body: JSON.stringify({ id: recordId, title: 'Must not persist' }) } : {}),
    })
  }

  it.each(['GET', 'POST', 'PUT', 'DELETE'] as const)('refuses %s before any fallback-organization data access', async (method) => {
    const currentRequest = request(method, otherOrganizationId)
    await expect(getAuthFromRequest(currentRequest)).resolves.toMatchObject({ sub: userId, tenantId, orgId: organizationId })
    const em = orm.em.fork()
    const before = await em.find(ScopeFixture, {})
    await em.execute('alter table organizations rename to organizations_unavailable')
    try {
      queries.length = 0
      const response = await route[method](currentRequest)
      expect(response.status).toBe(500)
      expect(await response.json()).toMatchObject({ code: 'DATABASE_ERROR' })
      expect(queries.some((query) => query.includes('crud_scope_boundary_fixtures'))).toBe(false)
    } finally {
      await em.execute('alter table organizations_unavailable rename to organizations')
    }
    expect(await orm.em.fork().find(ScopeFixture, {})).toEqual(before)
  })

  it.each(['GET', 'POST', 'PUT', 'DELETE'] as const)('refuses %s when a registered RBAC service fails to initialize', async (method) => {
    mockContainer.register('rbacService', asFunction(() => {
      throw new Error('[internal] RBAC initialization failed')
    }))
    const currentRequest = request(method, otherOrganizationId)
    await expect(getAuthFromRequest(currentRequest)).resolves.toMatchObject({ sub: userId, tenantId, orgId: organizationId })
    const before = await orm.em.fork().find(ScopeFixture, {})

    queries.length = 0
    const response = await route[method](currentRequest)

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ code: 'INTERNAL_ERROR' })
    expect(queries.some((query) => query.includes('crud_scope_boundary_fixtures'))).toBe(false)
    expect(await orm.em.fork().find(ScopeFixture, {})).toEqual(before)
  })

  it('serves only the resolved organization and writes to the selected non-home organization', async () => {
    const home = await route.GET(request('GET'))
    expect(home.status).toBe(200)
    expect(await home.json()).toMatchObject({ items: [{ id: recordId, title: 'Home' }], total: 1 })

    const switched = await route.GET(request('GET', otherOrganizationId))
    expect(switched.status).toBe(200)
    expect(await switched.json()).toMatchObject({ items: [{ title: 'Other' }], total: 1 })

    const createResponse = await route.POST(request('POST', otherOrganizationId))
    expect(createResponse.status).toBe(201)
    const created = await orm.em.fork().findOneOrFail(ScopeFixture, { title: 'Must not persist' })
    expect(created.tenantId).toBe(tenantId)
    expect(created.organizationId).toBe(otherOrganizationId)
  })
})
