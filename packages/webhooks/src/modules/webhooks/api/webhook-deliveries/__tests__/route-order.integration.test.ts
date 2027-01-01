/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { WebhookDeliveryEntity, WebhookEntity } from '../../../data/entities'
import { GET } from '../route'
import { findScopedDelivery, findScopedWebhook, resolveWebhookRequestScope } from '../../helpers'

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

const mockResolve = jest.fn()
const mockGetAuth = jest.fn()
const mockResolveScope = jest.fn().mockResolvedValue(null)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockResolve })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
  getAuthFromCookies: async () => null,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type ListBody = { items: Array<{ id: string; targetUrl: string }>; total: number; totalPages: number }

describeWithPostgres('webhook delivery list paging against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'webhooks', POSTGRES_USER: 'webhooks', POSTGRES_PASSWORD: 'webhooks' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [WebhookEntity, WebhookDeliveryEntity],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'webhooks', user: 'webhooks', password: 'webhooks',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('returns every delivery exactly once when walking pages over a shared createdAt', async () => {
    const activeOrm = orm
    if (!activeOrm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const createdAt = new Date('2026-11-15T10:00:00.000Z')
    const em = activeOrm.em.fork()
    try {
      const rows = Array.from({ length: 30 }, (_, index) => em.create(WebhookDeliveryEntity, {
        webhookId: randomUUID(),
        eventType: 'customers.person.created',
        messageId: `msg_${randomUUID()}`,
        payload: { index },
        status: 'pending',
        attemptNumber: 0,
        maxAttempts: 3,
        targetUrl: 'https://example.com/hook',
        organizationId,
        tenantId,
        enqueuedAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      }))
      await em.flush()
      const seededIds = rows.map((row) => row.id).sort()
      await em.getConnection().execute('analyze webhook_deliveries')
      const plan = await em.getConnection().execute<Array<{ 'QUERY PLAN': string }>>(
        'explain select id from webhook_deliveries where tenant_id = ? and organization_id = ? order by created_at desc limit 5 offset 5',
        [tenantId, organizationId],
      )
      expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toMatch(/Sort Key: \S*created_at DESC/)
      mockGetAuth.mockResolvedValue({ sub: randomUUID(), tenantId, orgId: organizationId, roles: ['admin'] })
      mockResolveScope.mockResolvedValue({
        tenantId,
        selectedId: organizationId,
        filterIds: [organizationId],
        allowedIds: [organizationId],
      })
      mockResolve.mockImplementation((key: string) => {
        if (key === 'em') return activeOrm.em.fork({ clear: true })
        if (key === 'rbacService') return { userHasAllFeatures: async () => false }
        throw new Error(`[internal] unexpected resolve(${key})`)
      })

      const walkedIds: string[] = []
      for (let page = 1; page <= 6; page += 1) {
        const response = await GET(new Request(`http://localhost/api/webhook-deliveries?page=${page}&pageSize=5`))
        expect(response.status).toBe(200)
        const body = (await response.json()) as ListBody
        expect(body.total).toBe(30)
        expect(body.totalPages).toBe(6)
        expect(body.items.every((item) => item.targetUrl === 'about:blank')).toBe(true)
        walkedIds.push(...body.items.map((item) => item.id))
      }

      expect(walkedIds).toHaveLength(30)
      expect([...walkedIds].sort()).toEqual(seededIds)
    } finally {
      await em.nativeDelete(WebhookDeliveryEntity, { organizationId, tenantId })
      mockResolveScope.mockResolvedValue(null)
    }
  }, 30_000)

  it('finds non-home records in all organizations while retaining feature and tenant boundaries', async () => {
    const activeOrm = orm
    if (!activeOrm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const tenantId = randomUUID()
    const homeOrganizationId = randomUUID()
    const organizationId = randomUUID()
    const em = activeOrm.em.fork()
    const webhook = em.create(WebhookEntity, {
      name: 'Non-home scoped webhook', url: 'https://example.com/scoped', secret: 'whsec_test_only',
      subscribedEvents: ['customers.person.created'], tenantId, organizationId,
    })
    await em.flush()
    const delivery = em.create(WebhookDeliveryEntity, {
      webhookId: webhook.id, eventType: 'customers.person.created', messageId: randomUUID(),
      payload: {}, targetUrl: webhook.url, tenantId, organizationId,
    })
    try {
      await em.flush()
      mockGetAuth.mockResolvedValue({ sub: randomUUID(), tenantId, orgId: homeOrganizationId })
      mockResolve.mockImplementation((key: string) => {
        if (key === 'em') return activeOrm.em.fork({ clear: true })
        if (key === 'rbacService') return { userHasAllFeatures: async () => false }
        return null
      })
      mockResolveScope.mockResolvedValue({ tenantId, selectedId: null, filterIds: null, allowedIds: null })
      const request = new Request('http://localhost/api/webhooks')
      const allScope = await resolveWebhookRequestScope(request)
      if (allScope instanceof Response) throw new Error('[internal] Unexpected scope response')
      expect(await findScopedWebhook(allScope.em, allScope, webhook.id)).toMatchObject({ id: webhook.id })
      expect(await findScopedDelivery(allScope.em, allScope, delivery.id)).toMatchObject({ id: delivery.id })

      mockResolveScope.mockResolvedValue({
        tenantId, selectedId: null, filterIds: [homeOrganizationId], allowedIds: [homeOrganizationId, organizationId],
      })
      const restrictedScope = await resolveWebhookRequestScope(request)
      if (restrictedScope instanceof Response) throw new Error('[internal] Unexpected scope response')
      expect(await findScopedWebhook(restrictedScope.em, restrictedScope, webhook.id)).toBeNull()
      expect(await findScopedDelivery(restrictedScope.em, restrictedScope, delivery.id)).toBeNull()

      const otherTenantScope = { ...allScope, tenantId: randomUUID() }
      expect(await findScopedWebhook(allScope.em, otherTenantScope, webhook.id)).toBeNull()
      expect(await findScopedDelivery(allScope.em, otherTenantScope, delivery.id)).toBeNull()
    } finally {
      await em.nativeDelete(WebhookDeliveryEntity, { tenantId, organizationId })
      await em.nativeDelete(WebhookEntity, { tenantId, organizationId })
      mockResolveScope.mockResolvedValue(null)
    }
  }, 30_000)
})
