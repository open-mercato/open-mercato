/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { NextRequest } from 'next/server'
import { AiTokenUsageEvent } from '../../../../data/entities'
import { getAiRequestAuth, getAiRequestContainer } from '../../../request-scope'
import { GET } from '../route'

jest.mock('../../../request-scope', () => ({
  getAiRequestAuth: jest.fn(),
  getAiRequestContainer: jest.fn(),
}))

const testWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? it : it.skip

testWithPostgres('scopes both usage totals and session rows to the selected organizations in PostgreSQL', async () => {
  const { GenericContainer, Wait } = await import('testcontainers')
  const credentials = { user: 'usage_test', password: randomUUID(), dbName: 'usage_test' }
  const postgres = await new GenericContainer('postgres:16')
    .withEnvironment({
      POSTGRES_DB: credentials.dbName, POSTGRES_USER: credentials.user, POSTGRES_PASSWORD: credentials.password,
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start()
  try {
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver, ...credentials, host: postgres.getHost(), port: postgres.getMappedPort(5432),
      entities: [AiTokenUsageEvent], driverOptions: getPgSessionConfig(),
    })
    try {
      await orm.schema.create()
      const em = orm.em.fork()
      const tenantId = randomUUID()
      const userId = randomUUID()
      const agentId = 'catalog.assistant'
      const home = randomUUID()
      const child = randomUUID()
      const excluded = randomUUID()
      const rbac = {
        loadAcl: async () => ({ isSuperAdmin: false, features: ['ai_assistant.settings.manage'] }),
        hasAllFeatures: (needed: string[], granted: string[]) => needed.every((name) => granted.includes(name)),
      }
      const mockContainer = getAiRequestContainer as jest.Mock
      const mockAuth = getAiRequestAuth as jest.Mock
      mockContainer.mockResolvedValue({
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return rbac
          throw new Error('[internal] Unexpected test dependency')
        },
      })
      const query = async (filterIds: string[], extra = '') => {
        mockAuth.mockResolvedValue({ sub: userId, tenantId, orgId: home, filterIds })
        const request = new NextRequest(
          'http://localhost/api/ai_assistant/usage/sessions?from=2026-05-01&to=2026-05-31' + extra,
        )
        const response = await GET(request)
        expect(response.status).toBe(200)
        return response.json()
      }

      for (const ids of [[child], [home, child], []]) {
        expect(await query(ids)).toMatchObject({ total: 0, sessions: [] })
      }

      const sharedSession = randomUUID()
      const homeSession = randomUUID()
      const rows = [
        { tenantId, organizationId: home, agentId, sessionId: sharedSession, inputTokens: 10 },
        { tenantId, organizationId: child, agentId, sessionId: sharedSession, inputTokens: 20 },
        { tenantId, organizationId: home, agentId, sessionId: homeSession, inputTokens: 2 },
        { tenantId, organizationId: excluded, agentId, sessionId: sharedSession, inputTokens: 100 },
        { tenantId, organizationId: excluded, agentId, sessionId: randomUUID(), inputTokens: 200 },
        { tenantId: randomUUID(), organizationId: home, agentId, sessionId: sharedSession, inputTokens: 1000 },
        { tenantId, organizationId: home, agentId: 'other.assistant', sessionId: sharedSession, inputTokens: 10000 },
      ].map((row) => em.create(AiTokenUsageEvent, {
        ...row, userId, moduleId: 'catalog', turnId: randomUUID(), stepIndex: 1,
        providerId: 'fixture', modelId: 'fixture', outputTokens: 1,
        createdAt: new Date(row.sessionId === homeSession ? '2026-05-04T12:00:00Z' : '2026-05-10T12:00:00Z'),
      }))
      await em.persist(rows).flush()

      const agentFilter = '&agentId=' + agentId
      expect(await query([child], agentFilter)).toMatchObject({
        total: 1, sessions: [{ sessionId: sharedSession, inputTokens: 20, stepCount: 1 }],
      })
      expect(await query([home], agentFilter + '&limit=1')).toMatchObject({
        total: 2, sessions: [{ sessionId: sharedSession, inputTokens: 10, stepCount: 1 }],
      })
      expect(await query([home, child], agentFilter)).toMatchObject({
        total: 2,
        sessions: [
          { sessionId: sharedSession, inputTokens: 30, stepCount: 2 },
          { sessionId: homeSession, inputTokens: 2, stepCount: 1 },
        ],
      })
      expect(await query([child], agentFilter + '&offset=1')).toMatchObject({ total: 1, sessions: [] })
      expect(await query([])).toMatchObject({ total: 0, sessions: [] })
    } finally {
      await orm.close(true)
    }
  } finally {
    await postgres.stop()
  }
}, 120_000)
