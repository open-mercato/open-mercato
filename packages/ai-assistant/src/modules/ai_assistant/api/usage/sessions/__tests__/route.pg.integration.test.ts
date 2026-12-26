/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import type { StartedTestContainer } from 'testcontainers'
import { AiTokenUsageEvent } from '../../../../data/entities'
import { GET } from '../route'

const mockAuth = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const mockContainer = jest.fn<(...args: unknown[]) => Promise<unknown>>()
jest.mock('../../../request-scope', () => ({
  getAiRequestAuth: (...args: unknown[]) => mockAuth(...args),
  getAiRequestContainer: (...args: unknown[]) => mockContainer(...args),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('usage sessions against isolated PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const childOrganizationId = randomUUID()
  const userId = randomUUID()
  const sessionId = randomUUID()

  function database() {
    if (!orm) throw new Error('[internal] Test database unavailable')
    return orm.em.fork()
  }
  async function request(filterIds: string[] | null, extra = '') {
    mockAuth.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId, filterIds })
    return GET(new Request(`http://localhost/api/ai_assistant/usage/sessions?from=2026-05-01&to=2026-05-31${extra}`) as Parameters<typeof GET>[0])
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'usage_test', POSTGRES_USER: 'usage_test', POSTGRES_PASSWORD: 'usage_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver, host: postgres.getHost(), port: postgres.getMappedPort(5432),
      dbName: 'usage_test', user: 'usage_test', password: 'usage_test',
      entities: [AiTokenUsageEvent], driverOptions: getPgSessionConfig(),
    })
    await orm.schema.create()
    mockContainer.mockImplementation(async () => ({
      resolve: (name: string) => {
        if (name === 'em') return database()
        if (name === 'rbacService') return {
          loadAcl: async () => ({ features: ['ai_assistant.settings.manage'], isSuperAdmin: true }),
        }
        throw new Error(`[internal] Unexpected test service ${name}`)
      },
    }))
  }, 120_000)

  afterAll(async () => {
    try { await orm?.close(true) } finally { await postgres?.stop({ timeout: 5000 }) }
  })

  beforeEach(async () => {
    await database().nativeDelete(AiTokenUsageEvent, {})
  })

  it.each([[organizationId], [organizationId, childOrganizationId], []])('returns empty scoped results for %j', async (...filterIds: string[]) => {
    const response = await request(filterIds)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ sessions: [], total: 0 })
  })

  it('aggregates only authorized organizations and retains tenant, agent and pagination filters', async () => {
    const em = database()
    for (const [eventTenantId, eventOrganizationId, agentId, tokens] of [
      [tenantId, organizationId, 'catalog.assistant', 10],
      [tenantId, childOrganizationId, 'catalog.assistant', 20],
      [tenantId, randomUUID(), 'catalog.assistant', 100],
      [randomUUID(), organizationId, 'catalog.assistant', 1000],
      [tenantId, organizationId, 'other.assistant', 10000],
    ] as const) {
      em.persist(em.create(AiTokenUsageEvent, {
        tenantId: eventTenantId, organizationId: eventOrganizationId, userId, agentId, moduleId: 'catalog',
        sessionId, turnId: randomUUID(), stepIndex: 0, providerId: 'fixture', modelId: 'fixture',
        inputTokens: tokens, outputTokens: 1, createdAt: new Date('2026-05-10T12:00:00Z'),
      }))
    }
    await em.flush()
    const single = await request([organizationId], '&agentId=catalog.assistant&limit=1')
    expect(single.status).toBe(200)
    expect(await single.json()).toMatchObject({ total: 1, sessions: [{ inputTokens: 10, stepCount: 1 }] })
    const combined = await request([organizationId, childOrganizationId], '&agentId=catalog.assistant')
    expect(combined.status).toBe(200)
    expect(await combined.json()).toMatchObject({ total: 1, sessions: [{ inputTokens: 30, stepCount: 2 }] })
    const offset = await request([organizationId], '&agentId=catalog.assistant&offset=1')
    expect(offset.status).toBe(200)
    expect(await offset.json()).toMatchObject({ total: 1, sessions: [] })
    const denied = await request([])
    expect(denied.status).toBe(200)
    expect(await denied.json()).toMatchObject({ total: 0, sessions: [] })
  })
})
