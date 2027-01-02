/** @jest-environment node */

import { createCacheService, type CacheStrategy } from '@open-mercato/cache'
import { createCommandHarness } from '../../../__tests__/helpers/commandHarness'
import {
  getCachedActiveWebhooks,
  setCachedActiveWebhooks,
} from '../../../lib/subscription-cache'

const WEBHOOK_ID = '123e4567-e89b-42d3-a456-426614174072'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'

let cache: CacheStrategy
let logWrite: () => Promise<unknown> = async () => null
const { container: mockContainer, log } = createCommandHarness((token) => {
  if (token === 'cache') return cache
  if (token === 'rbacService') return { userHasAllFeatures: async () => false, loadAcl: async () => null }
  return undefined
})

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: async () => ({
    tenantId: TENANT_ID,
    selectedId: ORGANIZATION_ID,
    filterIds: [ORGANIZATION_ID],
    allowedIds: [ORGANIZATION_ID],
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => ({
    id: WEBHOOK_ID,
    name: 'Hook',
    url: 'https://example.com/hook',
    subscribedEvents: ['catalog.product.created'],
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

import { DELETE, POST, PUT } from '../route'

function request(method: string, body?: unknown) {
  return new Request(`http://localhost/api/webhooks?id=${WEBHOOK_ID}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const writes: Array<[string, () => Promise<Response>]> = [
  ['create', () => POST(request('POST', {
    name: 'Hook',
    url: 'https://example.com/hook',
    subscribedEvents: ['catalog.product.created'],
  }))],
  ['update', () => PUT(request('PUT', { id: WEBHOOK_ID, isActive: false }))],
  ['delete', () => DELETE(request('DELETE'))],
]

describe('webhooks CRUD route inline subscription-cache invalidation', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    logWrite = async () => null
    log.mockImplementation(async () => logWrite())
    cache = createCacheService({ strategy: 'memory' })
    for (const tenantId of [TENANT_ID, OTHER_TENANT_ID]) {
      await setCachedActiveWebhooks(
        cache,
        tenantId,
        ORGANIZATION_ID,
        [{ id: WEBHOOK_ID, tenantId, organizationId: ORGANIZATION_ID, subscribedEvents: ['catalog.product.created'] }],
        60_000,
      )
      expect(await getCachedActiveWebhooks(cache, tenantId, ORGANIZATION_ID)).not.toBeNull()
    }
  })

  it.each(writes)('%s invalidates only the cache of its own tenant', async (_name, write) => {
    const response = await write()

    expect(response.ok).toBe(true)
    expect(await getCachedActiveWebhooks(cache, TENANT_ID, ORGANIZATION_ID)).toBeNull()
    expect(await getCachedActiveWebhooks(cache, OTHER_TENANT_ID, ORGANIZATION_ID)).not.toBeNull()
  })

  it.each(writes)('%s keeps the cache when the write is rolled back', async (_name, write) => {
    logWrite = async () => { throw new Error('[internal] action log unavailable') }

    const response = await write()

    expect(response.status).toBe(500)
    expect(await getCachedActiveWebhooks(cache, TENANT_ID, ORGANIZATION_ID)).not.toBeNull()
  })
})
