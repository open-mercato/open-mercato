import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  setRateLimiterResolver,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { POST, resetMissingRateLimiterDiagnostic } from '../route'

const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const mockExecute = jest.fn()
const mockFlush = jest.fn()
const mockLoggerError = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: function child() { return this },
  }),
}))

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

beforeEach(() => {
  jest.clearAllMocks()
  resetMissingRateLimiterDiagnostic()
  setRateLimiterResolver(null)
  delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
})

afterEach(() => {
  setRateLimiterResolver(null)
  delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
})

it('fails closed with 503 instead of 400 when resolving the rate limiter throws', async () => {
  const previousEnabled = process.env.RATE_LIMIT_ENABLED
  process.env.RATE_LIMIT_ENABLED = 'true'
  setRateLimiterResolver(() => {
    throw new Error('rate limit provider failed')
  })

  try {
    const res = await accept('00000000-0000-4000-8000-000000000001')
    expect(res.status).toBe(503)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  } finally {
    if (previousEnabled === undefined) delete process.env.RATE_LIMIT_ENABLED
    else process.env.RATE_LIMIT_ENABLED = previousEnabled
  }
})

it('returns 503 when the rate limiter is degraded on the trusted client-IP path', async () => {
  const limiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 1 })
  jest.spyOn(limiter, 'consume').mockResolvedValue({
    allowed: true,
    degraded: true,
    remainingPoints: 10,
    consumedPoints: 0,
    msBeforeNext: 0,
  })
  ;(globalThis as Record<string, unknown>)[RL_GLOBAL_KEY] = limiter

  try {
    const response = await accept('00000000-0000-4000-8000-000000000010')
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  } finally {
    await limiter.destroy()
  }
})

it('returns 503 when the rate limiter is degraded on the quote/fallback path without a trusted IP', async () => {
  const limiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  jest.spyOn(limiter, 'consume').mockResolvedValue({
    allowed: true,
    degraded: true,
    remainingPoints: 10,
    consumedPoints: 0,
    msBeforeNext: 0,
  })
  ;(globalThis as Record<string, unknown>)[RL_GLOBAL_KEY] = limiter
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
    id: 'quote-id',
    tenantId: 'tenant-id',
    organizationId: 'organization-id',
    status: 'sent',
  })

  try {
    const response = await accept('00000000-0000-4000-8000-000000000011')
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  } finally {
    await limiter.destroy()
  }
})

it('logs the misconfiguration once per process and skips rate limiting instead of returning 503 when no limiter is registered', async () => {
  setRateLimiterResolver(() => null)
  jest.mocked(findOneWithDecryption)
    .mockResolvedValueOnce({
      id: 'quote-id-1',
      tenantId: 'tenant-id',
      organizationId: 'organization-id',
      status: 'sent',
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({
      id: 'quote-id-2',
      tenantId: 'tenant-id',
      organizationId: 'organization-id',
      status: 'sent',
    })
    .mockResolvedValueOnce(null)
  mockExecute.mockResolvedValue({ orderId: 'order-id' })

  const firstResponse = await accept('00000000-0000-4000-8000-000000000012')
  const secondResponse = await accept('00000000-0000-4000-8000-000000000013')

  expect(firstResponse.status).toBe(200)
  expect(secondResponse.status).toBe(200)
  expect(mockLoggerError).toHaveBeenCalledTimes(1)
  expect(mockLoggerError).toHaveBeenCalledWith(
    expect.stringContaining('Rate limiter service is not registered'),
    expect.objectContaining({ route: 'sales.quotes.accept' }),
  )
  expect(mockExecute).toHaveBeenCalledTimes(2)
})
