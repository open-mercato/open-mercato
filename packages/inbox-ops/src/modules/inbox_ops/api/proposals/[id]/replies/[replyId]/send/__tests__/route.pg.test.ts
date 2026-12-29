import { randomUUID } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { GenericContainer, Wait } from 'testcontainers'
import { register as registerMessages } from '@open-mercato/core/modules/messages/di'
import { MessageExternalEmailWindow, MessageExternalRecipientDay } from '@open-mercato/core/modules/messages/data/entities'
import { InboxEmail, InboxProposal, InboxProposalAction } from '@open-mercato/inbox-ops/modules/inbox_ops/data/entities'
import { POST } from '../route'

const tenantId = randomUUID()
const organizationId = randomUUID()
const userId = randomUUID()
const mockCreateContainer = jest.fn()
const mockAuthenticatedActor = jest.fn()
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'fixture-delivery' }, error: null })

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuthenticatedActor(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateContainer(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({ emitInboxOpsEvent: jest.fn() }))
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/messagesIntegration', () => ({
  createMessageRecordForReply: async () => null,
}))
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: (...args: unknown[]) => mockSend(...args) } })),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Inbox reply send with persisted Messages quotas', () => {
  it('releases quota refusals and reconciles uncertain delivery with the original provider key', async () => {
    mockAuthenticatedActor.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    const postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_HOST_AUTH_METHOD: 'trust' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    const originalEnv = process.env
    let orm: MikroORM<PostgreSqlDriver> | undefined
    try {
      process.env = {
        ...originalEnv,
        RESEND_API_KEY: 'test-key',
        EMAIL_FROM: 'inbox@example.test',
        OM_TEST_MODE: 'false',
        OM_DISABLE_EMAIL_DELIVERY: 'false',
      }
      orm = await MikroORM.init({
        driver: PostgreSqlDriver,
        entities: [InboxEmail, InboxProposal, InboxProposalAction, MessageExternalEmailWindow, MessageExternalRecipientDay],
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'postgres',
        user: 'postgres',
      })
      await orm.schema.create()
      const em = orm.em.fork()
      const scope = { tenantId, organizationId }
      const email = em.create(InboxEmail, {
        ...scope, id: randomUUID(), forwardedByAddress: 'customer@example.test',
        toAddress: 'inbox@example.test', subject: 'Order', receivedAt: new Date(),
      })
      const proposal = em.create(InboxProposal, {
        ...scope, id: randomUUID(), inboxEmailId: email.id, summary: 'Order', participants: [], confidence: '1.00',
      })
      const reply = em.create(InboxProposalAction, {
        ...scope, id: randomUUID(), proposalId: proposal.id, actionType: 'draft_reply', sortOrder: 0,
        description: 'Reply to customer', confidence: '1.00', status: 'executed',
        payload: { to: 'customer@example.test', subject: 'Re: Order', body: 'Thank you.' },
        metadata: { fixture: true },
      })
      await em.flush()

      const request = () => new Request(
        `http://localhost/api/inbox_ops/proposals/${proposal.id}/replies/${reply.id}/send`, { method: 'POST' },
      )
      const installServices = (limit?: number) => {
        const container = createContainer().register({ em: asValue(em.fork()), eventBus: asValue(null) })
        if (limit !== undefined) container.register('moduleConfigService', asValue({ getValue: async () => limit }))
        registerMessages(container)
        mockCreateContainer.mockReturnValue(container)
      }
      const loadReply = () => em.fork().findOneOrFail(InboxProposalAction, { id: reply.id, ...scope })

      installServices(0)
      const exhausted = await POST(request())
      expect(exhausted.status).toBe(429)
      expect(Number(exhausted.headers.get('Retry-After'))).toBeGreaterThan(0)
      expect((await loadReply()).metadata).toEqual({ fixture: true })
      expect(mockSend).not.toHaveBeenCalled()

      installServices()
      expect((await POST(request())).status).toBe(503)
      expect((await loadReply()).metadata).toEqual({ fixture: true })
      expect(mockSend).not.toHaveBeenCalled()

      installServices(10)
      const keyId = randomUUID()
      mockAuthenticatedActor.mockResolvedValue({ sub: `api_key:${keyId}`, keyId, isApiKey: true, tenantId, orgId: organizationId })
      mockSend.mockRejectedValueOnce(new Error('interrupted response'))
      expect((await POST(request())).status).toBe(502)
      const uncertain = await loadReply()
      expect(uncertain.metadata).toMatchObject({
        fixture: true, replySendUncertainAt: expect.any(String), replySendKey: expect.any(String),
      })
      const sent = await POST(request())
      expect(sent.status).toBe(200)
      expect(await em.fork().count(MessageExternalEmailWindow, { tenantId, subjectId: keyId })).toBeGreaterThan(0)
      expect((await loadReply()).metadata).toMatchObject({
        fixture: true, replySentAt: expect.any(String), sentMessageId: 'fixture-delivery',
      })
      expect((await POST(request())).status).toBe(409)
      expect(mockSend).toHaveBeenCalledTimes(2)
      expect(mockSend.mock.calls[0][1].idempotencyKey).toBe(uncertain.metadata?.replySendKey)
      expect(mockSend.mock.calls[1][1].idempotencyKey).toBe(uncertain.metadata?.replySendKey)
    } finally {
      process.env = originalEnv
      try {
        await orm?.close(true)
      } finally {
        await postgres.stop()
      }
    }
  }, 120_000)
})
