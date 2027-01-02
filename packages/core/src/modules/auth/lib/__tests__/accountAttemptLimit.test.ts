/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { recordTelemetryRateLimitEvent, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => null,
  hasTelemetryMetricConsumer: () => false,
  hasTelemetryRateLimitObserver: () => true,
  recordTelemetryRateLimitEvent: jest.fn(),
  reportTelemetryError: jest.fn(),
}))

import {
  AccountAttemptLimitUnavailableError,
  resolveAccountAttemptKey,
  verifyWithinAccountAttemptLimit,
} from '@open-mercato/core/modules/auth/lib/accountAttemptLimit'

const emailHash = 'e'.repeat(64)
const accountConfig: RateLimitConfig = { points: 2, duration: 300, keyPrefix: 'login-account' }

const request = new Request('http://localhost/api/auth/login', { method: 'POST' })

describe('verifyWithinAccountAttemptLimit', () => {
  const originalEnv = process.env
  let service: RateLimiterService | null = null
  let accountId: string
  let onLimited: jest.Mock
  let verify: jest.Mock<Promise<boolean>, []>

  function attempt(overrides: Partial<Parameters<typeof verifyWithinAccountAttemptLimit>[0]> = {}) {
    return verifyWithinAccountAttemptLimit({
      req: request, emailHash, returningClient: null, accountId, accountConfig, verify, onLimited, ...overrides,
    })
  }

  beforeEach(() => {
    process.env = { ...originalEnv, OM_INTEGRATION_TEST: 'false', OM_TEST_AUTH_RATE_LIMIT_MODE: '', RATE_LIMIT_ENABLED: 'true' }
    accountId = randomUUID()
    jest.mocked(reportTelemetryError).mockClear()
    jest.mocked(recordTelemetryRateLimitEvent).mockClear()
    onLimited = jest.fn()
    verify = jest.fn(async () => false)
    service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: `test-${randomUUID()}`, trustProxyDepth: 0 })
    setRateLimiterResolver(() => service)
  })

  afterEach(async () => {
    await service?.destroy()
    service = null
    setRateLimiterResolver(null)
    process.env = originalEnv
  })

  it('refuses a matching password after the limit while still running the check', async () => {
    expect(await attempt()).toBe(false)
    expect(await attempt()).toBe(false)
    expect(onLimited).not.toHaveBeenCalled()

    verify.mockClear()
    verify.mockResolvedValue(true)
    expect(await attempt()).toBe(false)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(onLimited).toHaveBeenCalledTimes(1)
    expect(await attempt({ accountId: randomUUID() })).toBe(true)
  })

  it('charges the attempt before the check and gives it back only on a match', async () => {
    const consumedDuringCheck: Array<number | undefined> = []
    const consumedPoints = async () => (await service?.get(accountId, accountConfig))?.consumedPoints
    verify.mockImplementationOnce(async () => {
      consumedDuringCheck.push(await consumedPoints())
      return true
    })
    expect(await attempt()).toBe(true)
    expect(consumedDuringCheck).toEqual([1])
    expect(await consumedPoints()).toBe(0)

    expect(await attempt()).toBe(false)
    expect(await consumedPoints()).toBe(1)
  })

  it('gives the attempt back when the password could not be checked', async () => {
    verify.mockRejectedValue(new Error('hasher busy'))
    for (let index = 0; index < accountConfig.points * 2; index += 1) await expect(attempt()).rejects.toThrow('hasher busy')
    verify.mockResolvedValue(true)
    expect(await attempt()).toBe(true)
  })

  it('counts a returning browser separately, and only for the accounts it signed in to', async () => {
    const returningClient = { clientId: 'a'.repeat(32), accountIds: [randomUUID(), accountId] }
    const otherClient = { clientId: 'b'.repeat(32), accountIds: [randomUUID()] }
    await attempt()
    await attempt()
    verify.mockResolvedValue(true)
    expect(await attempt()).toBe(false)
    expect(await attempt({ returningClient: otherClient })).toBe(false)
    expect(await attempt({ returningClient })).toBe(true)

    verify.mockResolvedValue(false)
    await attempt({ returningClient })
    await attempt({ returningClient })
    verify.mockResolvedValue(true)
    expect(await attempt({ returningClient })).toBe(false)
    await service?.delete(resolveAccountAttemptKey(accountId, returningClient), accountConfig)
    expect(await attempt({ returningClient })).toBe(true)
  })

  it('makes the same store call when there is no account, and never reports it as limited', async () => {
    const consume = jest.spyOn(service!, 'consume')
    const read = jest.spyOn(service!, 'get')
    await attempt()
    for (let index = 0; index < accountConfig.points * 2; index += 1) expect(await attempt({ accountId: null })).toBe(false)
    expect(consume).toHaveBeenCalledTimes(1 + accountConfig.points * 2)
    expect(read).not.toHaveBeenCalled()
    expect(verify).toHaveBeenCalledTimes(1 + accountConfig.points * 2)
    expect(onLimited).not.toHaveBeenCalled()
    expect(recordTelemetryRateLimitEvent).not.toHaveBeenCalled()

    for (let index = 0; index < accountConfig.points; index += 1) await attempt()
    expect(onLimited).toHaveBeenCalledTimes(1)
    expect(recordTelemetryRateLimitEvent).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'limited_429' }))
  })

  it('does not extend the limit when attempts are given back after the counter was cleared', async () => {
    verify.mockImplementation(async () => {
      await service?.delete(accountId, accountConfig)
      throw new Error('hasher timed out')
    })
    for (let index = 0; index < accountConfig.points; index += 1) await expect(attempt()).rejects.toThrow('hasher timed out')

    verify.mockReset()
    verify.mockResolvedValue(false)
    for (let index = 0; index < accountConfig.points; index += 1) await attempt()
    expect(onLimited).not.toHaveBeenCalled()
    await attempt()
    expect(onLimited).toHaveBeenCalledTimes(1)
  })

  it.each([
    { outage: 'degraded store', padding: false },
    { outage: 'throwing store', padding: false },
    { outage: 'missing service', padding: false },
    { outage: 'degraded store', padding: true },
    { outage: 'throwing store', padding: true },
  ])(
    'fails closed before the check when shared enforcement is required ($outage, padding: $padding)',
    async ({ outage, padding }) => {
      if (outage === 'missing service') service = null
      else if (outage === 'throwing store') jest.spyOn(service!, 'consume').mockRejectedValue(new Error('store down'))
      const error = await attempt({ requireShared: true, ...(padding ? { accountId: null } : {}) }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(AccountAttemptLimitUnavailableError)
      expect((error as AccountAttemptLimitUnavailableError).response.status).toBe(503)
      expect(jest.mocked(reportTelemetryError).mock.calls).toEqual([[
        new Error('[internal] Staff sign-in rate limiter unavailable'),
        { module: 'auth', code: 'auth.staff_login_rate_limit_unavailable' },
      ]])
      expect(verify).not.toHaveBeenCalled()
    },
  )

  it.each(['throwing store', 'missing service', 'limiter disabled', 'integration-test bypass'])(
    'relies on the password check alone when shared enforcement is not required (%s)',
    async (situation) => {
      if (situation === 'missing service') service = null
      if (situation === 'throwing store') jest.spyOn(service!, 'consume').mockRejectedValue(new Error('store down'))
      if (situation === 'limiter disabled') {
        service = new RateLimiterService({ enabled: false, strategy: 'memory', keyPrefix: 'disabled', trustProxyDepth: 0 })
      }
      if (situation === 'integration-test bypass') {
        Object.assign(process.env, { OM_INTEGRATION_TEST: 'true', OM_TEST_MODE: '1', OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in' })
      }
      for (let index = 0; index < accountConfig.points; index += 1) expect(await attempt()).toBe(false)
      verify.mockResolvedValue(true)
      expect(await attempt()).toBe(true)
    },
  )
})
