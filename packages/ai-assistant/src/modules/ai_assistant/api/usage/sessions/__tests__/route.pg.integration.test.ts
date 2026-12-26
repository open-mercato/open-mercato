/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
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
      entities: [AiTokenUsageEvent],
    })
    try {
      await orm.schema.create()
      const em = orm.em.fork()
      const tenantId = randomUUID()
      const userId = randomUUID()
      const agentId = 'catalog.assistant'
      const home = randomUUID()
      const other = randomUUID()
      const rows = [home, other, randomUUID()].map((organizationId, index) => em.create(AiTokenUsageEvent, {
        tenantId, organizationId, userId, agentId, moduleId: 'catalog',
        sessionId: randomUUID(), turnId: randomUUID(), stepIndex: 1,
        providerId: 'fixture', modelId: 'fixture', inputTokens: index + 1, outputTokens: 2,
        createdAt: new Date('2026-05-04T12:00:00Z'),
      }))
      await em.persist(rows).flush()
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
      const query = async (filterIds: string[]) => {
        mockAuth.mockResolvedValue({ sub: userId, tenantId, orgId: home, filterIds })
        const request = new NextRequest(
          'http://localhost/api/ai_assistant/usage/sessions?from=2026-05-01&to=2026-05-31&agentId=' + agentId,
        )
        const response = await GET(request)
        expect(response.status).toBe(200)
        return response.json()
      }
      const selected = await query([other])
      expect(selected.total).toBe(1)
      expect(selected.sessions).toEqual([expect.objectContaining({ sessionId: rows[1].sessionId, inputTokens: 2 })])
      const both = await query([home, other])
      expect(both.total).toBe(2)
      expect(both.sessions.map((session: { sessionId: string }) => session.sessionId).sort())
        .toEqual([rows[0].sessionId, rows[1].sessionId].sort())
    } finally {
      await orm.close(true)
    }
  } finally {
    await postgres.stop()
  }
}, 120_000)
