import { createHash } from 'node:crypto'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RateLimitResult } from '@open-mercato/shared/lib/ratelimit/types'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import {
  buildCheckoutRateLimitKey,
  buildCheckoutSessionScopedRateLimitKey,
  checkoutPasswordRateLimitConfig,
  checkoutDeliveryOptionsRateLimitConfig,
  checkoutSessionCreateRateLimitConfig,
  checkoutSessionMutateIpRateLimitConfig,
  checkoutSessionMutateSessionRateLimitConfig,
  checkoutSessionOtherGetRateLimitConfig,
  checkoutPublicViewRateLimitConfig,
  checkoutStatusRateLimitConfig,
  checkoutSubmitRateLimitConfig,
  enforceCheckoutRateLimit,
} from '../rateLimiter'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

const POLISH_UNAVAILABLE = 'Usługa jest chwilowo niedostępna. Spróbuj ponownie później.'

function mockPolishTranslations() {
  jest.mocked(resolveTranslations).mockResolvedValue({
    translate: (key: string, fallback?: string) =>
      key === 'api.errors.rateLimitUnavailable' ? POLISH_UNAVAILABLE : (fallback ?? key),
  } as unknown as Awaited<ReturnType<typeof resolveTranslations>>)
}

function makeRateLimiter(trustProxyDepth: number): RateLimiterService {
  return { trustProxyDepth } as RateLimiterService
}

describe('buildCheckoutRateLimitKey', () => {
  it('ignores spoofed forwarding headers in direct mode and uses the bounded fallback', () => {
    const req = new Request('http://localhost', {
      headers: {
        'x-forwarded-for': 'attacker-controlled',
        'x-real-ip': 'attacker-controlled',
      },
    })

    expect(buildCheckoutRateLimitKey(req, makeRateLimiter(0), 'checkout-submit'))
      .toBe('checkout-submit:global')
  })

  it('uses the trusted right edge with one proxy', () => {
    const req = new Request('http://localhost', {
      headers: { 'x-forwarded-for': 'spoofed, 203.0.113.10' },
    })

    expect(buildCheckoutRateLimitKey(req, makeRateLimiter(1), 'checkout-password'))
      .toBe('checkout-password:203.0.113.10')
  })

  it('uses the configured trusted depth with multiple proxies', () => {
    const req = new Request('http://localhost', {
      headers: { 'x-forwarded-for': 'spoofed, 203.0.113.10, 192.0.2.5' },
    })

    expect(buildCheckoutRateLimitKey(req, makeRateLimiter(2), 'checkout-status'))
      .toBe('checkout-status:203.0.113.10')
  })

  it('uses the bounded fallback when the forwarded chain is undersized', () => {
    const req = new Request('http://localhost', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })

    expect(buildCheckoutRateLimitKey(req, makeRateLimiter(2), 'checkout-public-view'))
      .toBe('checkout-public-view:global')
  })
})

describe('enforceCheckoutRateLimit', () => {
  const allowedResult: RateLimitResult = {
    allowed: true,
    remainingPoints: 9,
    msBeforeNext: 0,
    consumedPoints: 1,
  }
  const degradedResult: RateLimitResult = { ...allowedResult, degraded: true }
  const rejectedResult: RateLimitResult = {
    allowed: false,
    remainingPoints: 0,
    msBeforeNext: 30_000,
    consumedPoints: 11,
  }

  beforeEach(() => {
    jest.mocked(resolveTranslations).mockRejectedValue(new Error('outside a request scope'))
  })

  function makeContainer(consume: jest.Mock | null, trustProxyDepth = 0) {
    return {
      hasRegistration: (name: string) => name !== 'rateLimiterService' || consume !== null,
      resolve: (name: string) => {
        if (name === 'rateLimiterService' && consume) return { trustProxyDepth, consume }
        throw new Error(`Unknown dependency: ${name}`)
      },
    }
  }

  type TestContainer = {
    resolve: (name: string) => unknown
    hasRegistration?: (name: string) => boolean
  }

  function enforce(container: TestContainer, posture: 'fail-open' | 'fail-closed') {
    return enforceCheckoutRateLimit({
      req: new Request('https://merchant.example/api/checkout/pay/donate/submit', { method: 'POST' }),
      container,
      config: checkoutSubmitRateLimitConfig,
      namespace: 'checkout-submit',
      errorMessage: 'Too many payment attempts. Please try again later.',
      posture,
    })
  }

  it.each([
    ['checkout-public-view', checkoutPublicViewRateLimitConfig, 'fail-open'],
    ['checkout-status', checkoutStatusRateLimitConfig, 'fail-open'],
    ['checkout-submit', checkoutSubmitRateLimitConfig, 'fail-closed'],
    ['checkout-password', checkoutPasswordRateLimitConfig, 'fail-closed'],
  ] as const)('isolates fallback resource decisions for %s', async (namespace, config, posture) => {
    const consume = jest.fn().mockResolvedValue(allowedResult)
    const resource = { tenantId: 'tenant-a', organizationId: 'org-a', id: 'link-a' }
    const check = (slug: string, forwarded: string, resolvedResource: typeof resource | null) => (
      enforceCheckoutRateLimit({
        req: new Request(`https://merchant.example/api/checkout/pay/${slug}`, {
          headers: { 'x-forwarded-for': forwarded },
        }),
        container: makeContainer(consume),
        config,
        namespace,
        errorMessage: 'Rate limited',
        posture,
        resolveResource: async () => resolvedResource,
      })
    )

    await check('link-a-slug', '203.0.113.10', resource)
    const resourceKey = consume.mock.calls[0][0]
    expect(resourceKey).toMatch(new RegExp(`^${namespace}:link:[a-f0-9]{64}$`))
    consume.mockImplementation(async (key) => key === resourceKey ? rejectedResult : allowedResult)

    const rejected = await check('link-a-slug', '203.0.113.11', resource)
    expect(rejected?.status).toBe(429)
    expect(rejected?.headers.get('Retry-After')).toBe('30')
    expect(await rejected?.json()).toEqual({ error: 'Rate limited' })
    expect(await check('link-b-slug', '203.0.113.10', { ...resource, tenantId: 'tenant-b', id: 'link-b' }))
      .toBeNull()
    await check('unresolved-slug-a', '203.0.113.10', null)
    await check('unresolved-slug-b', '203.0.113.11', null)

    expect(consume.mock.calls.slice(-2).map(([key]) => key)).toEqual([
      `${namespace}:global`,
      `${namespace}:global`,
    ])
  })

  it.each([
    [1, '203.0.113.10'],
    [2, '203.0.113.10, 192.0.2.5'],
  ])('uses the trusted IP without a resource lookup at proxy depth %i', async (depth, forwarded) => {
    const consume = jest.fn().mockResolvedValue(allowedResult)
    const resolveResource = jest.fn()
    await enforceCheckoutRateLimit({
      req: new Request('https://merchant.example', { headers: { 'x-forwarded-for': forwarded } }),
      container: makeContainer(consume, depth),
      config: checkoutSubmitRateLimitConfig,
      namespace: 'checkout-submit',
      errorMessage: 'Rate limited',
      posture: 'fail-closed',
      resolveResource,
    })
    expect(resolveResource).not.toHaveBeenCalled()
    expect(consume.mock.calls[0][0]).toBe('checkout-submit:203.0.113.10')
  })

  it.each([
    [undefined],
    ['203.0.113.10'],
  ])('uses the link bucket when a two-proxy chain is missing or incomplete (%j)', async (forwarded) => {
    const consume = jest.fn().mockResolvedValue(allowedResult)
    const resolveResource = jest.fn().mockResolvedValue({ tenantId: 'tenant-a', organizationId: 'org-a', id: 'link-a' })
    await enforceCheckoutRateLimit({
      req: new Request('https://merchant.example', { headers: forwarded ? { 'x-forwarded-for': forwarded } : undefined }),
      container: makeContainer(consume, 2),
      config: checkoutSubmitRateLimitConfig,
      namespace: 'checkout-submit',
      errorMessage: 'Rate limited',
      posture: 'fail-closed',
      resolveResource,
    })
    expect(resolveResource).toHaveBeenCalledTimes(1)
    expect(consume.mock.calls[0][0]).toMatch(/^checkout-submit:link:[a-f0-9]{64}$/)
  })

  it('rejects with 503 when the limiter reports a degraded decision and the endpoint fails closed', async () => {
    const consume = jest.fn().mockResolvedValue(degradedResult)

    const response = await enforce(makeContainer(consume), 'fail-closed')

    expect(response?.status).toBe(503)
    expect(await response?.json()).toEqual({
      error: 'Service temporarily unavailable. Please try again later.',
    })
  })

  it('rejects with 503 when the limiter throws and the endpoint fails closed', async () => {
    const consume = jest.fn().mockRejectedValue(new Error('backing store unreachable'))

    const response = await enforce(makeContainer(consume), 'fail-closed')

    expect(response?.status).toBe(503)
  })

  // The read-only endpoints deliberately keep the permissive posture: a limiter that
  // cannot decide must not take the public checkout page or its status polling down.
  it('serves the request when the limiter is degraded and the endpoint fails open', async () => {
    const consume = jest.fn().mockResolvedValue(degradedResult)

    expect(await enforce(makeContainer(consume), 'fail-open')).toBeNull()
  })

  it('serves the request when the limiter throws and the endpoint fails open', async () => {
    const consume = jest.fn().mockRejectedValue(new Error('backing store unreachable'))

    expect(await enforce(makeContainer(consume), 'fail-open')).toBeNull()
  })

  it('rejects with 503 when no limiter is registered and the endpoint fails closed', async () => {
    const response = await enforce(makeContainer(null), 'fail-closed')

    expect(response?.status).toBe(503)
  })

  async function withRateLimitEnv<T>(env: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
    const names = ['RATE_LIMIT_ENABLED', 'RATE_LIMIT_STRATEGY', 'OM_INTEGRATION_TEST', ...Object.keys(env)]
    const previous = new Map(names.map((name) => [name, process.env[name]]))
    for (const name of names) delete process.env[name]
    for (const [name, value] of Object.entries(env)) {
      if (value !== undefined) process.env[name] = value
    }
    try {
      return await run()
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }

  it.each([
    ['a valid default strategy', undefined],
    ['an invalid strategy', 'not-a-strategy'],
  ])('stays fail-open when no limiter is registered but rate limiting is disabled on purpose with %s', async (_label, strategy) => {
    const response = await withRateLimitEnv(
      { RATE_LIMIT_ENABLED: 'false', RATE_LIMIT_STRATEGY: strategy },
      () => enforce(makeContainer(null), 'fail-closed'),
    )

    expect(response).toBeNull()
  })

  it('stays fail-open for the submit link budget when rate limiting is disabled on purpose with an invalid strategy', async () => {
    const resolveResource = jest.fn()
    const response = await withRateLimitEnv(
      { RATE_LIMIT_ENABLED: 'false', RATE_LIMIT_STRATEGY: 'not-a-strategy' },
      () => enforceCheckoutRateLimit({
        req: new Request('https://merchant.example/api/checkout/pay/donate/submit', { method: 'POST' }),
        container: makeContainer(null),
        config: checkoutSubmitRateLimitConfig,
        namespace: 'checkout-submit',
        errorMessage: 'Too many payment attempts. Please try again later.',
        posture: 'fail-closed',
        checkoutSlug: 'donate',
        resolveResource,
      }),
    )

    expect(response).toBeNull()
    expect(resolveResource).not.toHaveBeenCalled()
  })

  it.each([
    ['explicitly enabled', 'true'],
    ['enabled by default', undefined],
  ])('rejects with 503 when no limiter is registered, rate limiting is %s and the strategy is invalid', async (_label, enabled) => {
    const response = await withRateLimitEnv(
      { RATE_LIMIT_ENABLED: enabled, RATE_LIMIT_STRATEGY: 'not-a-strategy' },
      () => enforce(makeContainer(null), 'fail-closed'),
    )

    expect(response?.status).toBe(503)
    expect(await response?.json()).toEqual({
      error: 'Service temporarily unavailable. Please try again later.',
    })
  })

  it('keeps the integration-test opt-in: rate limiting counts as enabled only when the test mode asks for it', async () => {
    const disabled = await withRateLimitEnv(
      { OM_INTEGRATION_TEST: 'true', RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_STRATEGY: 'not-a-strategy' },
      () => enforce(makeContainer(null), 'fail-closed'),
    )
    const enabled = await withRateLimitEnv(
      {
        OM_INTEGRATION_TEST: 'true',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        RATE_LIMIT_ENABLED: 'false',
        RATE_LIMIT_STRATEGY: 'not-a-strategy',
      },
      () => enforce(makeContainer(null), 'fail-closed'),
    )

    expect(disabled).toBeNull()
    expect(enabled?.status).toBe(503)
  })

  it('localizes the 503 for the request locale when no limiter is registered', async () => {
    mockPolishTranslations()

    const response = await enforce(makeContainer(null), 'fail-closed')

    expect(response?.status).toBe(503)
    expect(await response?.json()).toEqual({ error: POLISH_UNAVAILABLE })
  })

  it('localizes the 503 when the limiter is degraded or throws', async () => {
    mockPolishTranslations()

    const degraded = await enforce(makeContainer(jest.fn().mockResolvedValue(degradedResult)), 'fail-closed')
    const thrown = await enforce(makeContainer(jest.fn().mockRejectedValue(new Error('down'))), 'fail-closed')

    expect(await degraded?.json()).toEqual({ error: POLISH_UNAVAILABLE })
    expect(await thrown?.json()).toEqual({ error: POLISH_UNAVAILABLE })
  })

  it('uses an explicit caller-provided unavailableMessage across all fail-closed 503 paths', async () => {
    jest.mocked(resolveTranslations).mockClear()
    const enforceWithExplicit = (consume: jest.Mock | null) => enforceCheckoutRateLimit({
      req: new Request('https://merchant.example/api/checkout/pay/donate/submit', { method: 'POST' }),
      container: makeContainer(consume),
      config: checkoutSubmitRateLimitConfig,
      namespace: 'checkout-submit',
      errorMessage: 'Too many payment attempts. Please try again later.',
      unavailableMessage: POLISH_UNAVAILABLE,
      posture: 'fail-closed',
    })

    const unregistered = await enforceWithExplicit(null)
    const degraded = await enforceWithExplicit(jest.fn().mockResolvedValue(degradedResult))
    const thrown = await enforceWithExplicit(jest.fn().mockRejectedValue(new Error('down')))

    expect(unregistered?.status).toBe(503)
    expect(await unregistered?.json()).toEqual({ error: POLISH_UNAVAILABLE })
    expect(degraded?.status).toBe(503)
    expect(await degraded?.json()).toEqual({ error: POLISH_UNAVAILABLE })
    expect(thrown?.status).toBe(503)
    expect(await thrown?.json()).toEqual({ error: POLISH_UNAVAILABLE })
    expect(resolveTranslations).not.toHaveBeenCalled()
  })

  it('rejects before the link lookup when no limiter is registered, and localizes a degraded link-bucket decision', async () => {
    mockPolishTranslations()
    const resolveResource = jest.fn().mockResolvedValue({ tenantId: 'tenant-a', organizationId: 'org-a', id: 'link-a' })
    const enforceWithResource = (consume: jest.Mock | null) => enforceCheckoutRateLimit({
      req: new Request('https://merchant.example/api/checkout/pay/donate/submit', { method: 'POST' }),
      container: makeContainer(consume),
      config: checkoutSubmitRateLimitConfig,
      namespace: 'checkout-submit',
      errorMessage: 'Too many payment attempts. Please try again later.',
      posture: 'fail-closed',
      resolveResource,
    })

    const unregistered = await enforceWithResource(null)
    expect(unregistered?.status).toBe(503)
    expect(resolveResource).not.toHaveBeenCalled()

    const degraded = await enforceWithResource(jest.fn().mockResolvedValue(degradedResult))
    expect(degraded?.status).toBe(503)
    expect(await degraded?.json()).toEqual({ error: POLISH_UNAVAILABLE })
    expect(resolveResource).toHaveBeenCalledTimes(1)
  })

  it('falls back to the English 503 message when the translation lookup fails', async () => {
    const response = await enforce(makeContainer(null), 'fail-closed')

    expect(await response?.json()).toEqual({
      error: 'Service temporarily unavailable. Please try again later.',
    })
  })

  it('skips the check when no limiter is registered and the endpoint fails open', async () => {
    expect(await enforce(makeContainer(null), 'fail-open')).toBeNull()
  })

  it('rejects with 503 when resolving the limiter throws and the endpoint fails closed', async () => {
    const container = {
      resolve: () => {
        throw new Error('AwilixResolutionError: could not resolve rateLimiterService')
      },
    }

    expect((await enforce(container, 'fail-closed'))?.status).toBe(503)
    expect(await enforce(container, 'fail-open')).toBeNull()
  })

  it('returns the limiter 429 when the quota is exhausted', async () => {
    const consume = jest.fn().mockResolvedValue(rejectedResult)

    const response = await enforce(makeContainer(consume), 'fail-closed')

    expect(response?.status).toBe(429)
    expect(await response?.json()).toEqual({
      error: 'Too many payment attempts. Please try again later.',
    })
  })

  it('allows the request when the limiter decides there is quota left', async () => {
    const consume = jest.fn().mockResolvedValue(allowedResult)

    expect(await enforce(makeContainer(consume), 'fail-closed')).toBeNull()
    expect(consume).toHaveBeenCalledWith('checkout-submit:global', checkoutSubmitRateLimitConfig)
  })
})

describe('checkout password limits', () => {
  const config = { points: 5, duration: 60, keyPrefix: 'checkout-password' }
  const allow = { allowed: true, remainingPoints: 4, msBeforeNext: 0, consumedPoints: 1 }

  function checkPassword(slug: string, consume: jest.Mock, trustProxyDepth = 0) {
    return enforceCheckoutRateLimit({
      req: new Request('https://merchant.example', { headers: { 'x-forwarded-for': '192.0.2.14' } }),
      container: { resolve: () => ({ consume, trustProxyDepth }) },
      config,
      namespace: 'checkout-password',
      posture: 'fail-closed',
      errorMessage: 'Too many attempts',
      checkoutSlug: slug,
    })
  }

  it('uses independent checkout buckets without trusting forwarding headers in direct mode', async () => {
    const consume = jest.fn().mockResolvedValue(allow)
    await checkPassword('morning', consume)
    await checkPassword('afternoon', consume)
    await checkPassword('morning', consume)

    const [first, second, repeated] = consume.mock.calls.map(([key]) => key)
    expect(first).toMatch(/^checkout-password:link:[a-f0-9]{64}$/)
    expect(second).not.toEqual(first)
    expect(repeated).toEqual(first)
  })

  it('applies a separate source budget before checking the link', async () => {
    const consume = jest.fn().mockResolvedValue(allow)
    await checkPassword('morning', consume, 1)

    expect(consume).toHaveBeenNthCalledWith(1, 'checkout-password:ip:192.0.2.14', config)
    expect(consume).toHaveBeenNthCalledWith(2, expect.stringMatching(/^checkout-password:link:/), config)
  })

  it('keys the link budget on the server-resolved link when a resolver is supplied', async () => {
    const consume = jest.fn().mockResolvedValue(allow)
    const resource = { id: 'link-a', tenantId: 'tenant-a', organizationId: 'org-a' }
    const check = (resolved: typeof resource | null) => enforceCheckoutRateLimit({
      req: new Request('https://merchant.example', { headers: { 'x-forwarded-for': '192.0.2.14' } }),
      container: { resolve: () => ({ consume, trustProxyDepth: 1 }) },
      config,
      namespace: 'checkout-password',
      posture: 'fail-closed',
      errorMessage: 'Too many attempts',
      checkoutSlug: 'morning',
      resolveResource: async () => resolved,
    })

    await check(resource)
    await check(null)

    const keys = consume.mock.calls.map(([key]) => key)
    expect(keys[0]).toBe('checkout-password:ip:192.0.2.14')
    expect(keys[1]).toMatch(/^checkout-password:link:[a-f0-9]{64}$/)
    expect(keys[1]).not.toBe(`checkout-password:link:${createHash('sha256').update('morning').digest('hex')}`)
    expect(keys[3]).toBe('checkout-password:global')
  })
})

describe('enforceCheckoutRateLimit keyOverride (session buckets)', () => {
  const allowed: RateLimitResult = { allowed: true, remainingPoints: 59, msBeforeNext: 0, consumedPoints: 1 }
  const rejected: RateLimitResult = { allowed: false, remainingPoints: 0, msBeforeNext: 10_000, consumedPoints: 61 }

  beforeEach(() => {
    jest.mocked(resolveTranslations).mockRejectedValue(new Error('outside a request scope'))
  })

  function containerWith(consume: jest.Mock | null) {
    return {
      hasRegistration: (name: string) => name !== 'rateLimiterService' || consume !== null,
      resolve: (name: string) => {
        if (name === 'rateLimiterService' && consume) return { trustProxyDepth: 1, consume }
        throw new Error(`Unknown dependency: ${name}`)
      },
    }
  }

  const req = () => new Request('https://shop.example/api/checkout/sessions/current', {
    method: 'PATCH',
    headers: { 'x-forwarded-for': '203.0.113.10' },
  })

  it('keys the bucket by the override alone, never by the IP or a resource', async () => {
    const consume = jest.fn().mockResolvedValue(allowed)
    const resolveResource = jest.fn()
    const key = buildCheckoutSessionScopedRateLimitKey('checkout-session-mutate', 'a'.repeat(64))
    const result = await enforceCheckoutRateLimit({
      req: req(),
      container: containerWith(consume),
      config: checkoutSessionMutateSessionRateLimitConfig,
      namespace: 'checkout-session-mutate',
      errorMessage: 'Rate limited',
      posture: 'fail-closed',
      keyOverride: key,
      resolveResource,
    })
    expect(result).toBeNull()
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume.mock.calls[0][0]).toBe(`checkout-session-mutate:session:${'a'.repeat(64)}`)
    expect(resolveResource).not.toHaveBeenCalled()
  })

  it('answers 429 from the override bucket and 503 fail-closed without a limiter', async () => {
    const limited = await enforceCheckoutRateLimit({
      req: req(),
      container: containerWith(jest.fn().mockResolvedValue(rejected)),
      config: checkoutSessionMutateSessionRateLimitConfig,
      namespace: 'checkout-session-mutate',
      errorMessage: 'Rate limited',
      posture: 'fail-closed',
      keyOverride: 'checkout-session-mutate:session:hash',
    })
    expect(limited?.status).toBe(429)

    const unavailable = await enforceCheckoutRateLimit({
      req: req(),
      container: containerWith(null),
      config: checkoutSessionMutateSessionRateLimitConfig,
      namespace: 'checkout-session-mutate',
      errorMessage: 'Rate limited',
      posture: 'fail-closed',
      keyOverride: 'checkout-session-mutate:session:hash',
    })
    expect(unavailable?.status).toBe(503)
  })

  it('lets a fail-open read through without a limiter', async () => {
    const result = await enforceCheckoutRateLimit({
      req: req(),
      container: containerWith(null),
      config: checkoutSessionOtherGetRateLimitConfig,
      namespace: 'checkout-session-other-get',
      errorMessage: 'Rate limited',
      posture: 'fail-open',
      keyOverride: 'checkout-session-other-get:session:hash',
    })
    expect(result).toBeNull()
  })

  it('refuses keyOverride combined with checkoutSlug as a programming error', async () => {
    await expect(enforceCheckoutRateLimit({
      req: req(),
      container: containerWith(jest.fn().mockResolvedValue(allowed)),
      config: checkoutSessionMutateSessionRateLimitConfig,
      namespace: 'checkout-session-mutate',
      errorMessage: 'Rate limited',
      posture: 'fail-closed',
      keyOverride: 'checkout-session-mutate:session:hash',
      checkoutSlug: 'donate',
    })).rejects.toThrow('[internal]')
  })

  it('ships the §13 session budgets', () => {
    expect(checkoutSessionCreateRateLimitConfig).toMatchObject({ points: 20, duration: 60 })
    expect(checkoutSessionMutateSessionRateLimitConfig).toMatchObject({ points: 60, duration: 60 })
    expect(checkoutSessionMutateIpRateLimitConfig).toMatchObject({ points: 120, duration: 60 })
    expect(checkoutSessionOtherGetRateLimitConfig).toMatchObject({ points: 120, duration: 60 })
    expect(checkoutDeliveryOptionsRateLimitConfig).toMatchObject({ points: 30, duration: 60, keyPrefix: 'checkout-delivery-options' })
  })
})
