import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { RATE_LIMIT_FALLBACK_KEY, setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { POST } from '../route'

const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const mockExecute = jest.fn()
const mockFlush = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => null }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => name === 'commandBus'
      ? { execute: mockExecute }
      : { fork: () => ({ transactional: async (operation: (trx: object) => unknown) =>
        operation({ persist: jest.fn(), flush: mockFlush }),
      }) },
  }),
}))
jest.mock('../../../../lib/statusHelpers', () => ({ resolveStatusEntryIdByValue: async () => 'confirmed' }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

function accept(token: string): Promise<Response> {
  return POST(new Request('https://shop.example/api/sales/quotes/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://shop.example', 'x-forwarded-for': '203.0.113.1' },
    body: JSON.stringify({ token }),
  }))
}

it('keeps unresolved requests and verified quote resources in separate budgets', async () => {
  const limiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  const consume = jest.spyOn(limiter, 'consume').mockImplementation(async (key) => ({
    allowed: key !== RATE_LIMIT_FALLBACK_KEY,
    remainingPoints: 0,
    consumedPoints: 1,
    msBeforeNext: 60_000,
  }))
  ;(globalThis as Record<string, unknown>)[RL_GLOBAL_KEY] = limiter
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null).mockResolvedValueOnce({
    id: 'quote-id',
    tenantId: 'tenant-id',
    organizationId: 'organization-id',
    status: 'sent',
  })
  mockExecute.mockResolvedValue({ orderId: 'order-id' })

  try {
    expect((await accept('00000000-0000-4000-8000-000000000001')).status).toBe(429)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
    expect((await accept('00000000-0000-4000-8000-000000000002')).status).toBe(200)
    expect(consume.mock.calls.map(([key]) => key)).toEqual([
      RATE_LIMIT_FALLBACK_KEY,
      'quote:tenant-id:organization-id:quote-id',
    ])
  } finally {
    delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
    await limiter.destroy()
  }
})

it('fails closed with 503 instead of 400 when resolving the rate limiter throws', async () => {
  mockExecute.mockClear()
  mockFlush.mockClear()
  const previousEnabled = process.env.RATE_LIMIT_ENABLED
  process.env.RATE_LIMIT_ENABLED = 'true'
  delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
  setRateLimiterResolver(() => {
    throw new Error('rate limit provider failed')
  })

  try {
    const res = await accept('00000000-0000-4000-8000-000000000001')
    expect(res.status).toBe(503)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  } finally {
    setRateLimiterResolver(null)
    if (previousEnabled === undefined) delete process.env.RATE_LIMIT_ENABLED
    else process.env.RATE_LIMIT_ENABLED = previousEnabled
  }
})
