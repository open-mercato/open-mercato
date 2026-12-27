/** @jest-environment node */

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

const tenantId = 'tenant-1'
const requestOrganizationId = 'org-1'
const organizationId = 'org-2'
const webhook = { id: 'webhook-1', tenantId, organizationId }
const timestamp = new Date('2026-06-01T10:00:00.000Z')
const delivery = {
  id: 'delivery-1',
  webhookId: webhook.id,
  tenantId,
  organizationId,
  status: 'failed',
  responseStatus: 503,
  errorMessage: 'Fixture delivery diagnostic',
  targetUrl: 'https://receiver.example/hook',
  payload: { ping: true },
  responseBody: 'Fixture response',
  responseHeaders: { 'x-fixture': 'value' },
  enqueuedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
}

const userHasAllFeatures = jest.fn()
const queryBuilder = {
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  select: jest.fn(),
  orderBy: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  offset: jest.fn().mockReturnThis(),
  getResultAndCount: jest.fn(async () => [[delivery], 1]),
}
const em = {
  fork: () => em,
  refresh: jest.fn(async () => undefined),
  createQueryBuilder: () => queryBuilder,
}
const auth = { sub: 'user-1', tenantId, orgId: requestOrganizationId, roles: [] }
const container = { resolve: (key: string) => key === 'em' ? em : { userHasAllFeatures } }
const captured = { beforeList: undefined as ((query: object, ctx: CrudCtx) => Promise<void>) | undefined }

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: (options: { hooks: typeof captured }) => {
    captured.beforeList = options.hooks.beforeList
    return { metadata: {}, GET: jest.fn() }
  },
}))

jest.mock('../../helpers', () => ({
  ...jest.requireActual('../../helpers'),
  resolveWebhookRequestScope: async () => ({ auth, container, em, tenantId, organizationId: requestOrganizationId }),
  findScopedWebhook: async () => webhook,
  findScopedDelivery: async () => delivery,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => webhook,
  findWithDecryption: async () => [{ ...webhook, name: 'Fixture webhook' }],
}))

jest.mock('../../../lib/integration-state', () => ({
  isWebhookIntegrationEnabled: async () => true,
}))

jest.mock('../../../lib/delivery', () => ({
  createWebhookDelivery: async () => delivery,
  processWebhookDeliveryJob: async () => undefined,
  resetWebhookDeliveryForRetry: async () => true,
}))

jest.mock('../../../lib/queue', () => ({
  enqueueWebhookDelivery: async () => undefined,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import { GET as getDelivery } from '../[id]/route'
import { POST as retryDelivery } from '../[id]/retry/route'
import { POST as testWebhook } from '../../webhooks/[id]/test/route'
import '../route'

describe('webhook delivery response authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([false, true])('scopes delivery list diagnostics to the row organization (secret access: %s)', async (allowed) => {
    userHasAllFeatures.mockImplementation(async (_user, _features, scope) =>
      scope.organizationId === organizationId ? allowed : !allowed,
    )
    const request = new Request('http://localhost/api/webhook-deliveries')
    const ctx = {
      auth,
      container,
      organizationScope: { allowedIds: [requestOrganizationId, organizationId] },
      request,
    } as unknown as CrudCtx
    const response = await captured.beforeList?.({}, ctx).catch((error: unknown) => error)

    expect(response).toBeInstanceOf(Response)
    await expect((response as Response).json()).resolves.toMatchObject({
      items: [{
        webhookName: 'Fixture webhook',
        targetUrl: allowed ? delivery.targetUrl : 'about:blank',
        errorMessage: allowed ? delivery.errorMessage : null,
        responseStatus: delivery.responseStatus,
      }],
    })
    expect(userHasAllFeatures).toHaveBeenCalledWith(auth.sub, ['webhooks.secrets'], { tenantId, organizationId })
  })

  describe.each([
    { name: 'detail', handler: getDelivery, id: delivery.id, method: 'GET' },
    { name: 'retry', handler: retryDelivery, id: delivery.id, method: 'POST' },
    { name: 'test', handler: testWebhook, id: webhook.id, method: 'POST' },
  ])('$name', ({ handler, id, method }) => {
    it.each([false, true])('scopes protected diagnostics to the record (secret access: %s)', async (allowed) => {
      userHasAllFeatures.mockImplementation(async (_user, _features, scope) =>
        scope.organizationId === organizationId ? allowed : !allowed,
      )
      const request = new Request('http://localhost/api/webhooks', { method })
      const response = await handler(request, { params: Promise.resolve({ id }) })
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(body.delivery ?? body).toMatchObject({
        id: delivery.id,
        targetUrl: allowed ? delivery.targetUrl : 'about:blank',
        errorMessage: allowed ? delivery.errorMessage : null,
        responseBody: allowed ? delivery.responseBody : null,
        responseHeaders: allowed ? delivery.responseHeaders : null,
        responseStatus: delivery.responseStatus,
        payload: delivery.payload,
      })
      expect(userHasAllFeatures).toHaveBeenCalledWith(auth.sub, ['webhooks.secrets'], { tenantId, organizationId })
    })
  })
})
