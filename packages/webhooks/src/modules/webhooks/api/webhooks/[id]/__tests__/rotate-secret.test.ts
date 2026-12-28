/** @jest-environment node */

import { LockMode } from '@mikro-orm/postgresql'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const WEBHOOK_ID = '123e4567-e89b-12d3-a456-426614174088'
const CURRENT_VERSION = '2026-06-01T10:00:00.000Z'
const STALE_VERSION = '2026-06-01T09:00:00.000Z'
const INITIAL_WEBHOOK_SECRET = ['whsec', Buffer.from('rotate-secret-initial-fixture').toString('base64')].join('_')

const mockLoggerInfo = jest.fn()
const mockAudit = jest.fn()
const mockEmitWebhooksEvent = jest.fn(async () => undefined)
const mockFindScopedWebhook = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: function child() { return this },
  }),
}))

jest.mock('../../../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => mockEmitWebhooksEvent(...args),
}))

const mockTx = {
  flush: jest.fn(async () => undefined),
}
const mockEm = {
  fork: jest.fn(() => mockEm),
  transactional: jest.fn(async <T>(work: (tx: typeof mockTx) => Promise<T>) => work(mockTx)),
}
const mockContainer = {
  resolve: (name: string) => {
    if (name === 'em') return mockEm
    if (name === 'actionLogService') return { log: mockAudit }
    if (name === 'rateLimiterService') return { trustProxyDepth: 1 }
    if (name === 'commandOptimisticLockGuardService') throw new Error('not registered')
    return null
  },
}

jest.mock('../../../helpers', () => ({
  json: (payload: unknown, init: ResponseInit = { status: 200 }) =>
    new Response(JSON.stringify(payload), {
      ...init,
      headers: { 'content-type': 'application/json' },
    }),
  resolveWebhookRequestScope: jest.fn(async () => ({
    container: mockContainer,
    em: mockEm,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    allowedOrganizationIds: ['org-1'],
    auth: { sub: 'actor-42', tenantId: 'tenant-1', orgId: 'org-1', roles: ['admin'] },
  })),
  findScopedWebhook: (...args: unknown[]) => mockFindScopedWebhook(...args),
}))

import { POST } from '../rotate-secret/route'

function buildWebhook() {
  return {
    id: WEBHOOK_ID,
    secret: INITIAL_WEBHOOK_SECRET,
    previousSecret: null as string | null,
    previousSecretSetAt: null as Date | null,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    updatedAt: new Date(CURRENT_VERSION),
  }
}

describe('POST /api/webhooks/[id]/rotate-secret (WHK-09)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
  })

  it('locks the webhook row inside a transaction, rotates secret, and emits a secret-free security audit log', async () => {
    const webhook = buildWebhook()
    mockFindScopedWebhook.mockResolvedValueOnce(webhook)

    const request = new Request(`http://localhost/api/webhooks/${WEBHOOK_ID}/rotate-secret`, {
      method: 'POST',
      headers: {
        [OPTIMISTIC_LOCK_HEADER_NAME]: CURRENT_VERSION,
        'x-forwarded-for': '203.0.113.7',
      },
    })

    const response = await POST(request, { params: Promise.resolve({ id: WEBHOOK_ID }) })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { success: boolean; secret: string; previousSecretSetAt: string }
    expect(body.success).toBe(true)
    expect(body.secret).toMatch(/^whsec_/)
    expect(body.secret).not.toBe(INITIAL_WEBHOOK_SECRET)
    expect(webhook.previousSecret).toBe(INITIAL_WEBHOOK_SECRET)
    expect(mockEm.transactional).toHaveBeenCalledTimes(1)
    expect(mockFindScopedWebhook).toHaveBeenCalledWith(mockTx, expect.anything(), WEBHOOK_ID, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    })
    expect(mockTx.flush).toHaveBeenCalledTimes(1)
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      'Webhook signing secret rotated',
      {
        actorId: 'actor-42',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        webhookId: WEBHOOK_ID,
        clientIp: '203.0.113.7',
      },
    )
    expect(mockAudit).toHaveBeenCalledWith({
      actorUserId: 'actor-42', tenantId: 'tenant-1', organizationId: 'org-1',
      commandId: 'webhooks.secret.rotated', resourceKind: 'webhooks.endpoint', resourceId: WEBHOOK_ID,
    }, mockTx)
    const serializedLog = JSON.stringify([mockLoggerInfo.mock.calls, mockAudit.mock.calls[0][0]])
    expect(serializedLog).not.toContain(body.secret)
    expect(serializedLog).not.toContain(INITIAL_WEBHOOK_SECRET)
  })

  it('rejects a stale optimistic-lock version with 409 before mutating secrets', async () => {
    const webhook = buildWebhook()
    mockFindScopedWebhook.mockResolvedValueOnce(webhook)

    const request = new Request(`http://localhost/api/webhooks/${WEBHOOK_ID}/rotate-secret`, {
      method: 'POST',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: STALE_VERSION },
    })

    const response = await POST(request, { params: Promise.resolve({ id: WEBHOOK_ID }) })

    expect(response.status).toBe(409)
    const body = (await response.json()) as { code: string; currentUpdatedAt: string }
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.currentUpdatedAt).toBe(CURRENT_VERSION)
    expect(webhook.secret).toBe(INITIAL_WEBHOOK_SECRET)
    expect(mockAudit).not.toHaveBeenCalled()
    expect(mockTx.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })
})
