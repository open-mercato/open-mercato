/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { DashboardAttentionState } from '../../../../data/entities'
import { POST } from '../route'

const scope = { tenantId: randomUUID(), organizationId: null }
const userId = randomUUID()
let orm: MikroORM<PostgreSqlDriver>
const container = { resolve: () => orm.em }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => ({ sub: userId, tenantId: scope.tenantId }) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => container }))
jest.mock('@open-mercato/core/modules/auth/lib/userDataSubject', () => ({ resolveUserDataSubject: async () => userId }))
jest.mock('../../../../lib/layoutScope', () => ({ resolveDashboardOrganization: async () => scope.organizationId }))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({ runRouteMutationGuards: async () => ({ ok: true, runAfterSuccess: async () => {} }) }))
jest.mock('@open-mercato/shared/modules/analytics', () => ({ getAllAnalyticsAttentionRules: () => [{ id: 'sales.orders.unpaid' }] }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: EntityManager, entity: typeof DashboardAttentionState, where: object, options: object) => em.findOne(entity, where, options),
}))

const withPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

withPostgres('attention state concurrent writes', () => {
  let postgres: StartedTestContainer
  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_HOST_AUTH_METHOD: 'trust' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2)).start()
    orm = await MikroORM.init({ driver: PostgreSqlDriver, entities: [DashboardAttentionState],
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'postgres', user: 'postgres' })
    await orm.schema.create()
  }, 120_000)
  afterEach(async () => { await orm.em.fork().nativeDelete(DashboardAttentionState, {}) })
  afterAll(async () => { await orm?.close(true); await postgres?.stop() })

  const mutate = (action: 'dismiss' | 'snooze' | 'restore', updatedAt = OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION) => POST(new Request('http://localhost/api/dashboards/attention/state', {
    method: 'POST', headers: { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt },
    body: JSON.stringify({ ruleId: 'sales.orders.unpaid', action, count: 4, hours: 24 }),
  }))

  test('two first saves in all-organizations scope produce one state and one conflict', async () => {
    const responses = await Promise.all([mutate('dismiss'), mutate('snooze')])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
    expect(await orm.em.fork().count(DashboardAttentionState, {})).toBe(1)
    const conflict = responses.find((response) => response.status === 409)!
    expect(await conflict.json()).toMatchObject({ code: 'optimistic_lock_conflict' })
  })

  test('a stale version cannot overwrite a later choice', async () => {
    const first = await (await mutate('dismiss')).json()
    expect((await mutate('snooze', first.updatedAt)).status).toBe(200)
    expect((await mutate('dismiss', first.updatedAt)).status).toBe(409)
    expect(await orm.em.fork().findOneOrFail(DashboardAttentionState, { userId })).toMatchObject({ state: 'snoozed' })
  })

  test('returns the persisted version for the next update even when the previous writer’s clock was ahead', async () => {
    expect((await mutate('dismiss')).status).toBe(200)
    const previous = new Date(Date.now() + 60_000)
    await orm.em.fork().nativeUpdate(DashboardAttentionState, { userId }, { updatedAt: previous })

    const response = await mutate('snooze', previous.toISOString())
    expect(response.status).toBe(200)
    const saved = await response.json()
    const state = await orm.em.fork().findOneOrFail(DashboardAttentionState, { userId })
    expect(saved.updatedAt).toBe(state.updatedAt?.toISOString())
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(previous.getTime())
    expect((await mutate('dismiss', saved.updatedAt)).status).toBe(200)
  })

  test('restoring a state prevents a stale tab from recreating it', async () => {
    const first = await (await mutate('dismiss')).json()
    expect((await mutate('restore', first.updatedAt)).status).toBe(200)
    expect((await mutate('dismiss', first.updatedAt)).status).toBe(409)
    expect(await orm.em.fork().count(DashboardAttentionState, {})).toBe(0)
  })
})
