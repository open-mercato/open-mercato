/** @jest-environment node */
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { RATE_LIMIT_UNAVAILABLE_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { checkAuthRateLimit } from '../rateLimitCheck'

jest.mock('@open-mercato/core/bootstrap', () => ({ getCachedRateLimiterService: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

const ipConfig = { points: 20, duration: 60, keyPrefix: 'login_ip' }
const compoundConfig = { points: 5, duration: 60, keyPrefix: 'login' }
const allowed = { allowed: true, remainingPoints: 4, msBeforeNext: 60_000, consumedPoints: 1 }
const fallbackKey = 'global'

function checkStaffLimit(email = 'staff@example.test', requireShared = true) {
  return checkAuthRateLimit({
    req: new Request('http://localhost/api/auth/login', { method: 'POST' }),
    ipConfig,
    compoundConfig,
    compoundIdentifier: email,
    requireShared,
    isolateByIdentifierWithoutTrustedIp: true,
  })
}

describe('staff login limiter outage policy', () => {
  const originalEnv = process.env
  let service: RateLimiterService

  beforeEach(() => {
    jest.resetAllMocks()
    process.env = { ...originalEnv, RATE_LIMIT_ENABLED: 'true' }
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.OM_TEST_MODE
    service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'rl' })
    jest.mocked(getCachedRateLimiterService).mockReturnValue(service)
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? '',
    } as Awaited<ReturnType<typeof resolveTranslations>>)
  })

  afterEach(() => {
    process.env = originalEnv
    jest.restoreAllMocks()
  })

  it('returns the same generic 503 without shared enforcement regardless of the identity', async () => {
    for (const email of ['staff@example.test', 'unknown@example.test', '']) {
      const result = await checkStaffLimit(email)
      expect(result.error?.status).toBe(503)
      expect(await result.error?.json()).toEqual({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK })
      expect(result.compoundKey).toBeNull()
    }
  })

  it('uses shared enforcement for both buckets and retains the normal 429 decision', async () => {
    const consume = jest.spyOn(service, 'consume').mockResolvedValueOnce(allowed).mockResolvedValueOnce({
      ...allowed, allowed: false, remainingPoints: 0,
    })
    const result = await checkStaffLimit()
    expect(consume).toHaveBeenNthCalledWith(
      1, expect.stringMatching(/^global:v2:/), { ...compoundConfig, requireShared: true },
    )
    expect(consume).toHaveBeenNthCalledWith(2, fallbackKey, { ...ipConfig, requireShared: true })
    expect(result.error?.status).toBe(429)
    expect(result.error?.headers.get('Retry-After')).toBe('60')
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('returns the localized outage response when the compound store returns a degraded decision', async () => {
    const consume = jest.spyOn(service, 'consume').mockResolvedValueOnce({ ...allowed, degraded: true })
    const localized = 'Localized outage'
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (key: string, fallback?: string) => key === 'api.errors.rateLimitUnavailable' ? localized : fallback ?? '',
    } as Awaited<ReturnType<typeof resolveTranslations>>)
    const result = await checkStaffLimit()
    expect(result.error?.status).toBe(503)
    expect(await result.error?.json()).toEqual({ error: localized })
    expect(result.compoundKey).toBeNull()
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume).toHaveBeenCalledWith(
      expect.stringMatching(/^global:v2:/), { ...compoundConfig, requireShared: true },
    )
  })

  it('reports only a sanitized outage when the backend throws', async () => {
    jest.spyOn(service, 'consume').mockRejectedValue(new Error('private backend and bucket details'))
    const result = await checkStaffLimit()
    expect(result.error?.status).toBe(503)
    expect(await result.error?.json()).toEqual({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK })
    expect(reportTelemetryError).toHaveBeenCalledWith(
      new Error('[internal] Staff sign-in rate limiter unavailable'),
      { module: 'auth', code: 'auth.staff_login_rate_limit_unavailable' },
    )
  })

  it('fails closed with the fallback message when the limiter and translations are unavailable', async () => {
    jest.mocked(getCachedRateLimiterService).mockReturnValue(null)
    jest.mocked(resolveTranslations).mockRejectedValue(new Error('translations unavailable'))
    const result = await checkStaffLimit()
    expect(result.error?.status).toBe(503)
    expect(await result.error?.json()).toEqual({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK })
  })

  it('honors the explicit global disable even when limiter setup would fail', async () => {
    process.env.RATE_LIMIT_ENABLED = 'false'
    jest.mocked(getCachedRateLimiterService).mockReturnValue(null)
    expect(await checkStaffLimit()).toEqual({ error: null, compoundKey: null })
    expect(getCachedRateLimiterService).not.toHaveBeenCalled()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('fails open on backend errors when shared enforcement is off', async () => {
    const consume = jest.spyOn(service, 'consume').mockRejectedValue(new Error('backend down'))
    expect(await checkStaffLimit('staff@example.test', false)).toEqual({ error: null, compoundKey: null })
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume).toHaveBeenCalledWith(expect.stringMatching(/^global:v2:/), compoundConfig)
  })

  it('fails closed with 503 in directModeFallbackMode=slowdown when the shared aggregate or burst store is degraded or throws', async () => {
    // 1. Degraded on aggregate ceiling check (first consume) -> 503 before allocating identifier buckets
    jest.spyOn(service, 'consume')
      .mockResolvedValueOnce({ ...allowed, degraded: true })
    const aggregateDegradedResult = await checkAuthRateLimit({
      req: new Request('http://localhost/api/auth/login', { method: 'POST' }),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'staff@example.test',
      requireShared: true,
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown',
      directModeSlowdownDelayMs: 0,
    })
    expect(aggregateDegradedResult.error?.status).toBe(503)
    expect(aggregateDegradedResult.compoundKey).toBeNull()

    // 2. Aggregate passes, burst monitor degraded (second consume) -> 503 before allocating identifier buckets
    jest.spyOn(service, 'consume')
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce({ ...allowed, degraded: true })
    const degradedResult = await checkAuthRateLimit({
      req: new Request('http://localhost/api/auth/login', { method: 'POST' }),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'staff@example.test',
      requireShared: true,
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown',
      directModeSlowdownDelayMs: 0,
    })
    expect(degradedResult.error?.status).toBe(503)
    expect(degradedResult.compoundKey).toBeNull()

    // 3. Aggregate passes, burst monitor throws -> 503 before allocating identifier buckets
    jest.spyOn(service, 'consume')
      .mockResolvedValueOnce(allowed)
      .mockRejectedValueOnce(new Error('redis lost during fallback consume'))
    const threwResult = await checkAuthRateLimit({
      req: new Request('http://localhost/api/auth/login', { method: 'POST' }),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'staff@example.test',
      requireShared: true,
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown',
      directModeSlowdownDelayMs: 0,
    })
    expect(threwResult.error?.status).toBe(503)
    expect(threwResult.compoundKey).toBeNull()
  })
})
