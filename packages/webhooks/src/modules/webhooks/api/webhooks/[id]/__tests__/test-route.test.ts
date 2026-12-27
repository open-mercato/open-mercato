/** @jest-environment node */

const WEBHOOK_ID = '123e4567-e89b-12d3-a456-426614174091'
const timestamp = new Date('2026-06-01T10:00:00.000Z')

const webhook = {
  id: WEBHOOK_ID,
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  timeoutMs: 60_000,
}

const delivery = {
  id: '223e4567-e89b-12d3-a456-426614174091',
  webhookId: WEBHOOK_ID,
  eventType: 'webhooks.test.ping',
  messageId: 'msg-1',
  status: 'delivered',
  responseStatus: 200,
  errorMessage: null,
  attemptNumber: 1,
  maxAttempts: 5,
  targetUrl: 'https://example.com/hook',
  durationMs: 25,
  enqueuedAt: timestamp,
  lastAttemptAt: timestamp,
  deliveredAt: timestamp,
  createdAt: timestamp,
  payload: { ping: true, test: true },
  responseBody: 'ok',
  responseHeaders: {},
  nextRetryAt: null,
  updatedAt: timestamp,
}

let grantedFeatures: string[] = ['webhooks.test']

const mockUserHasAllFeatures = jest.fn(async (_sub: string, required: string[]) =>
  required.every((feature) => grantedFeatures.includes(feature)),
)
const mockCreateWebhookDelivery = jest.fn(async () => delivery)
const mockProcessWebhookDeliveryJob = jest.fn(async () => ({ status: 'delivered', deliveryId: delivery.id }))
const mockEm = {
  fork: () => mockEm,
  refresh: jest.fn(async () => undefined),
}
const mockContainer = {
  resolve: (key: string) => {
    if (key === 'em') return mockEm
    if (key === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    return null
  },
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => 'localized:' + key }),
}))

jest.mock('../../../../lib/integration-state', () => ({
  isWebhookIntegrationEnabled: jest.fn(async () => true),
}))

jest.mock('../../../../lib/delivery', () => ({
  createWebhookDelivery: (...args: unknown[]) => mockCreateWebhookDelivery(...args),
  processWebhookDeliveryJob: (...args: unknown[]) => mockProcessWebhookDeliveryJob(...args),
}))

jest.mock('../../../helpers', () => {
  const actual = jest.requireActual('../../../helpers')
  return {
    ...actual,
    resolveWebhookRequestScope: jest.fn(async () => ({
      container: mockContainer,
      em: mockEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: [] },
    })),
    findScopedWebhook: jest.fn(async () => webhook),
    findScopedDelivery: jest.fn(async () => delivery),
  }
})

import { MAX_TEST_DELIVERY_TIMEOUT_MS, metadata, POST } from '../test/route'

function postTest(body: unknown) {
  return POST(
    new Request(`http://localhost/api/webhooks/${WEBHOOK_ID}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: WEBHOOK_ID }) },
  )
}

describe('POST /api/webhooks/[id]/test hardening (WHK-13)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    grantedFeatures = ['webhooks.test']
  })

  it('declares rate limiting on POST metadata', () => {
    expect(metadata.POST.rateLimit).toEqual(
      expect.objectContaining({
        points: expect.any(Number),
        duration: expect.any(Number),
        keyPrefix: 'webhooks:test',
      }),
    )
  })

  it('allows webhooks.test.* events for webhooks.test-only callers and caps timeoutMs', async () => {
    const response = await postTest({ eventType: 'webhooks.test.custom' })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ delivery: { payload: delivery.payload } })
    expect(mockProcessWebhookDeliveryJob).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ deliveryId: delivery.id }),
      expect.objectContaining({
        scheduleRetries: false,
        timeoutMs: MAX_TEST_DELIVERY_TIMEOUT_MS,
      }),
    )
  })

  it('forbids arbitrary domain event spoofing for webhooks.test-only callers without webhooks.manage', async () => {
    const response = await postTest({ eventType: 'sales.order.paid', payload: { amount: 9999 } })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ error: 'localized:webhooks.errors.customEventPermission' })
    expect(mockCreateWebhookDelivery).not.toHaveBeenCalled()
    expect(mockProcessWebhookDeliveryJob).not.toHaveBeenCalled()
  })

  it('permits custom non-test eventType for callers holding webhooks.manage (backward compatibility)', async () => {
    grantedFeatures = ['webhooks.test', 'webhooks.manage']

    const response = await postTest({ eventType: 'catalog.product.created', payload: { id: 'p1' } })

    expect(response.status).toBe(200)
    expect(mockCreateWebhookDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'catalog.product.created' }),
    )
  })

  it('rejects unexpected body fields via .strict()', async () => {
    const response = await postTest({ eventType: 'webhooks.test.ping', unexpected: true })

    expect(response.status).toBe(400)
    expect(mockCreateWebhookDelivery).not.toHaveBeenCalled()
  })
})
