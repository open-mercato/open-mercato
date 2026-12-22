import { asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'

const mockResolveTranslations = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
}))

const mockLoggerInstance = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: jest.fn(),
}
mockLoggerInstance.child.mockImplementation(() => mockLoggerInstance)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => mockLoggerInstance),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import { RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimitResult } from '@open-mercato/shared/lib/ratelimit/types'
import {
  acquireEmailThreadSummaryFlight,
  checkEmailThreadSummaryRateLimit,
  type EmailThreadSummaryFlightKey,
} from '../emailThreadSummaryGuards'

const identity = { userId: 'user-ada', tenantId: 'tenant-1' }

const RATE_LIMIT_ENV_KEYS = [
  'RATE_LIMIT_CRM_EMAIL_SUMMARY_POINTS',
  'RATE_LIMIT_CRM_EMAIL_SUMMARY_DURATION',
  'RATE_LIMIT_CRM_EMAIL_SUMMARY_BLOCK_DURATION',
] as const

function buildContainer(registrations: Record<string, unknown> = {}): AwilixContainer {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  for (const [name, value] of Object.entries(registrations)) container.register({ [name]: asValue(value) })
  return container
}

function buildThrowingContainer(name: string, message: string): AwilixContainer {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    [name]: {
      resolve: () => {
        throw new Error(message)
      },
    },
  })
  return container
}

function allowedResult(overrides: Partial<RateLimitResult> = {}): RateLimitResult {
  return { allowed: true, remainingPoints: 9, msBeforeNext: 0, consumedPoints: 1, ...overrides }
}

describe('checkEmailThreadSummaryRateLimit', () => {
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of RATE_LIMIT_ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    mockResolveTranslations.mockReset()
    mockResolveTranslations.mockResolvedValue({
      translate: (key: string, fallback: string) => `${fallback} [${key}]`,
    })
  })

  afterEach(() => {
    for (const key of RATE_LIMIT_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  it('lets generation proceed when no rate limiter is registered', async () => {
    await expect(checkEmailThreadSummaryRateLimit(buildContainer(), identity)).resolves.toBeNull()
    expect(mockResolveTranslations).not.toHaveBeenCalled()
  })

  it('consumes one point from the per-user, per-tenant bucket with the 10-per-60-seconds default', async () => {
    const consume = jest.fn(async () => allowedResult())

    await expect(
      checkEmailThreadSummaryRateLimit(buildContainer({ rateLimiterService: { consume } }), identity),
    ).resolves.toBeNull()

    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume).toHaveBeenCalledWith('user-ada:tenant-1', {
      points: 10,
      duration: 60,
      blockDuration: undefined,
      keyPrefix: 'crm_email_summary',
    })
  })

  it('keeps separate buckets for the same user in two tenants', async () => {
    const consume = jest.fn(async () => allowedResult())
    const container = buildContainer({ rateLimiterService: { consume } })

    await checkEmailThreadSummaryRateLimit(container, { userId: 'user-ada', tenantId: 'tenant-1' })
    await checkEmailThreadSummaryRateLimit(container, { userId: 'user-ada', tenantId: 'tenant-2' })
    await checkEmailThreadSummaryRateLimit(container, { userId: 'user-ben', tenantId: 'tenant-1' })

    expect(consume.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      'user-ada:tenant-1',
      'user-ada:tenant-2',
      'user-ben:tenant-1',
    ])
  })

  it('reads its limits from the CRM_EMAIL_SUMMARY environment prefix', async () => {
    process.env.RATE_LIMIT_CRM_EMAIL_SUMMARY_POINTS = '3'
    process.env.RATE_LIMIT_CRM_EMAIL_SUMMARY_DURATION = '120'
    process.env.RATE_LIMIT_CRM_EMAIL_SUMMARY_BLOCK_DURATION = '30'
    const consume = jest.fn(async () => allowedResult())

    await checkEmailThreadSummaryRateLimit(buildContainer({ rateLimiterService: { consume } }), identity)

    expect(consume).toHaveBeenCalledWith('user-ada:tenant-1', {
      points: 3,
      duration: 120,
      blockDuration: 30,
      keyPrefix: 'crm_email_summary',
    })
  })

  it('answers 429 with the translated message and retry headers when the bucket is exhausted', async () => {
    const consume = jest.fn(async () => allowedResult({ allowed: false, remainingPoints: 0, msBeforeNext: 41_500 }))

    const response = await checkEmailThreadSummaryRateLimit(
      buildContainer({ rateLimiterService: { consume } }),
      identity,
    )

    expect(response).not.toBeNull()
    expect(response?.status).toBe(429)
    await expect(response?.json()).resolves.toEqual({
      error: `${RATE_LIMIT_ERROR_FALLBACK} [${RATE_LIMIT_ERROR_KEY}]`,
    })
    expect(response?.headers.get('Retry-After')).toBe('42')
    expect(response?.headers.get('X-RateLimit-Limit')).toBe('10')
    expect(response?.headers.get('X-RateLimit-Remaining')).toBe('0')
  })

  it('fails open when the limiter could only produce a degraded decision', async () => {
    const consume = jest.fn(async () => allowedResult({ degraded: true }))
    await expect(
      checkEmailThreadSummaryRateLimit(buildContainer({ rateLimiterService: { consume } }), identity),
    ).resolves.toBeNull()
  })

  it('fails open when the limiter throws, and reports the shape only', async () => {
    const consume = jest.fn(async () => {
      throw new RangeError('[internal] redis down at cache.internal:6379')
    })
    mockLoggerInstance.warn.mockClear()
    mockReportError.mockClear()

    await expect(
      checkEmailThreadSummaryRateLimit(buildContainer({ rateLimiterService: { consume } }), identity),
    ).resolves.toBeNull()

    expect(mockLoggerInstance.warn).toHaveBeenCalledWith('Email thread summary rate limit check failed open', {
      errorName: 'RangeError',
      tenantId: identity.tenantId,
    })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, context] = mockReportError.mock.calls[0] as [Error, Record<string, unknown>]
    expect(reported.message).toBe('[internal] email_thread_summary_rate_limit_unavailable')
    expect(context).toEqual({
      module: 'customers',
      code: 'customers.email_thread_summary_rate_limit_unavailable',
      attributes: { errorName: 'RangeError' },
    })
    expect(JSON.stringify([mockLoggerInstance.warn.mock.calls, context])).not.toContain('cache.internal')
  })

  it('reports nothing when the limiter allows the request', async () => {
    const consume = jest.fn(async () => allowedResult())
    mockReportError.mockClear()

    await expect(
      checkEmailThreadSummaryRateLimit(buildContainer({ rateLimiterService: { consume } }), identity),
    ).resolves.toBeNull()

    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('fails open when the limiter cannot be constructed', async () => {
    await expect(
      checkEmailThreadSummaryRateLimit(
        buildThrowingContainer('rateLimiterService', '[internal] limiter construction failed'),
        identity,
      ),
    ).resolves.toBeNull()
  })

  it('fails open when translations cannot be resolved', async () => {
    mockResolveTranslations.mockRejectedValue(new Error('[internal] no request scope'))
    const consume = jest.fn(async () => allowedResult({ allowed: false }))
    await expect(
      checkEmailThreadSummaryRateLimit(buildContainer({ rateLimiterService: { consume } }), identity),
    ).resolves.toBeNull()
    expect(consume).not.toHaveBeenCalled()
  })
})

describe('acquireEmailThreadSummaryFlight', () => {
  const key: EmailThreadSummaryFlightKey = {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    entityId: 'entity-1',
    messageSetDigest: 'a'.repeat(64),
    locale: 'pl',
  }
  const cacheKey = `customers:email-thread-summary:inflight:tenant-1:org-1:entity-1:${'a'.repeat(64)}:pl`

  function buildCache() {
    const store = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (name: string) => store.get(name) ?? null),
      set: jest.fn(async (name: string, value: unknown) => {
        store.set(name, value)
      }),
      delete: jest.fn(async (name: string) => store.delete(name)),
    }
    return { cache, store }
  }

  it('acquires without a marker when no cache is registered', async () => {
    const flight = await acquireEmailThreadSummaryFlight(buildContainer(), key)
    expect(flight.acquired).toBe(true)
    if (!flight.acquired) return
    await expect(flight.release()).resolves.toBeUndefined()
  })

  it('acquires without a marker when the cache cannot be constructed', async () => {
    const flight = await acquireEmailThreadSummaryFlight(
      buildThrowingContainer('cache', '[internal] cache construction failed'),
      key,
    )
    expect(flight.acquired).toBe(true)
  })

  it('stores a random token under the summary key for 45 seconds', async () => {
    const { cache, store } = buildCache()

    const flight = await acquireEmailThreadSummaryFlight(buildContainer({ cache }), key)

    expect(flight.acquired).toBe(true)
    expect(cache.get).toHaveBeenCalledWith(cacheKey)
    expect(cache.set).toHaveBeenCalledTimes(1)
    const [storedKey, token, options] = cache.set.mock.calls[0] as unknown[]
    expect(storedKey).toBe(cacheKey)
    expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(options).toEqual({ ttl: 45_000 })
    expect(store.get(cacheKey)).toBe(token)
  })

  it('refuses a second request for the same key while the marker is held', async () => {
    const { cache, store } = buildCache()
    const container = buildContainer({ cache })
    const first = await acquireEmailThreadSummaryFlight(container, key)
    const heldToken = store.get(cacheKey)

    const second = await acquireEmailThreadSummaryFlight(container, key)

    expect(first.acquired).toBe(true)
    expect(second).toEqual({ acquired: false })
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(store.get(cacheKey)).toBe(heldToken)
  })

  it.each([
    ['tenant', { tenantId: 'tenant-2' }],
    ['organization', { organizationId: 'org-2' }],
    ['record', { entityId: 'entity-2' }],
    ['message set', { messageSetDigest: 'b'.repeat(64) }],
    ['locale', { locale: 'en' }],
  ])('does not block a request that differs by %s', async (_label, difference) => {
    const { cache } = buildCache()
    const container = buildContainer({ cache })
    await acquireEmailThreadSummaryFlight(container, key)

    const other = await acquireEmailThreadSummaryFlight(container, { ...key, ...difference })

    expect(other.acquired).toBe(true)
    expect(cache.set).toHaveBeenCalledTimes(2)
  })

  it('removes its marker on release, so the next request can run', async () => {
    const { cache, store } = buildCache()
    const container = buildContainer({ cache })
    const first = await acquireEmailThreadSummaryFlight(container, key)
    if (!first.acquired) throw new Error('[internal] expected the first flight to be acquired')

    await first.release()

    expect(cache.delete).toHaveBeenCalledTimes(1)
    expect(cache.delete).toHaveBeenCalledWith(cacheKey)
    expect(store.has(cacheKey)).toBe(false)
    const next = await acquireEmailThreadSummaryFlight(container, key)
    expect(next.acquired).toBe(true)
  })

  it('leaves the marker alone on release when another request holds it by then', async () => {
    const { cache, store } = buildCache()
    const flight = await acquireEmailThreadSummaryFlight(buildContainer({ cache }), key)
    if (!flight.acquired) throw new Error('[internal] expected the flight to be acquired')
    store.set(cacheKey, 'token-of-a-later-request')

    await flight.release()

    expect(cache.delete).not.toHaveBeenCalled()
    expect(store.get(cacheKey)).toBe('token-of-a-later-request')
  })

  it('does not delete on release when its marker already expired', async () => {
    const { cache, store } = buildCache()
    const flight = await acquireEmailThreadSummaryFlight(buildContainer({ cache }), key)
    if (!flight.acquired) throw new Error('[internal] expected the flight to be acquired')
    store.delete(cacheKey)

    await flight.release()

    expect(cache.delete).not.toHaveBeenCalled()
  })

  it('fails open when the cache cannot be read', async () => {
    const { cache } = buildCache()
    cache.get.mockRejectedValueOnce(new Error('[internal] cache read failed'))

    const flight = await acquireEmailThreadSummaryFlight(buildContainer({ cache }), key)

    expect(flight.acquired).toBe(true)
    expect(cache.set).not.toHaveBeenCalled()
    if (!flight.acquired) return
    await flight.release()
    expect(cache.delete).not.toHaveBeenCalled()
  })

  it('fails open when the marker cannot be written', async () => {
    const { cache } = buildCache()
    cache.set.mockRejectedValueOnce(new Error('[internal] cache write failed'))

    const flight = await acquireEmailThreadSummaryFlight(buildContainer({ cache }), key)

    expect(flight.acquired).toBe(true)
    if (!flight.acquired) return
    await flight.release()
    expect(cache.delete).not.toHaveBeenCalled()
  })

  it('swallows cache errors on release', async () => {
    const { cache } = buildCache()
    const readFails = await acquireEmailThreadSummaryFlight(buildContainer({ cache }), key)
    if (!readFails.acquired) throw new Error('[internal] expected the flight to be acquired')
    cache.get.mockRejectedValueOnce(new Error('[internal] cache read failed'))
    await expect(readFails.release()).resolves.toBeUndefined()

    cache.delete.mockRejectedValueOnce(new Error('[internal] cache delete failed'))
    await expect(readFails.release()).resolves.toBeUndefined()
    expect(cache.delete).toHaveBeenCalledTimes(1)
  })
})
