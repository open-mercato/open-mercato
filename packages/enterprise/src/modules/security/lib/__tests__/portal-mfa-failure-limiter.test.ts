import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import {
  DEFAULT_PORTAL_MFA_FAILURE_LIMIT,
  DEFAULT_PORTAL_MFA_FAILURE_WINDOW_SECONDS,
  PORTAL_MFA_FAILURE_LIMITER_KEY_PREFIX,
  createPortalMfaFailureLimiter,
  portalMfaFailureLimiterFullKey,
  readPortalMfaFailureLimitConfig,
} from '../portal-mfa-failure-limiter'

jest.mock('@open-mercato/core/bootstrap', () => ({ getCachedRateLimiterService: jest.fn() }))

const mockGetCachedRateLimiterService = getCachedRateLimiterService as jest.MockedFunction<
  typeof getCachedRateLimiterService
>

const principal = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  customerUserId: '33333333-3333-4333-8333-333333333333',
}
const otherPrincipal = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  customerUserId: '66666666-6666-4666-8666-666666666666',
}

function createStore(): RateLimiterService {
  return new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
}

describe('portal MFA failure limiter', () => {
  let store: RateLimiterService

  beforeEach(() => {
    store = createStore()
    mockGetCachedRateLimiterService.mockReset()
  })

  afterEach(async () => {
    await store.destroy()
  })

  describe('readPortalMfaFailureLimitConfig', () => {
    it('defaults to 10 failures per 15 minutes under the portal-mfa prefix', () => {
      expect(readPortalMfaFailureLimitConfig({})).toEqual({
        points: DEFAULT_PORTAL_MFA_FAILURE_LIMIT,
        duration: DEFAULT_PORTAL_MFA_FAILURE_WINDOW_SECONDS,
        blockDuration: 0,
        keyPrefix: PORTAL_MFA_FAILURE_LIMITER_KEY_PREFIX,
      })
      expect(DEFAULT_PORTAL_MFA_FAILURE_LIMIT).toBe(10)
      expect(DEFAULT_PORTAL_MFA_FAILURE_WINDOW_SECONDS).toBe(900)
    })

    it('honours valid env overrides', () => {
      expect(readPortalMfaFailureLimitConfig({
        OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT: '3',
        OM_SECURITY_PORTAL_MFA_FAILURE_WINDOW_SECONDS: '120',
      })).toMatchObject({ points: 3, duration: 120 })
    })

    it.each(['', 'abc', '0', '-5', 'NaN'])('falls back to defaults for invalid value %p', (value) => {
      expect(readPortalMfaFailureLimitConfig({
        OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT: value,
        OM_SECURITY_PORTAL_MFA_FAILURE_WINDOW_SECONDS: value,
      })).toMatchObject({
        points: DEFAULT_PORTAL_MFA_FAILURE_LIMIT,
        duration: DEFAULT_PORTAL_MFA_FAILURE_WINDOW_SECONDS,
      })
    })
  })

  it('keys the limiter per tenant and customer user', () => {
    expect(portalMfaFailureLimiterFullKey(principal)).toBe(`portal-mfa:${principal.tenantId}:${principal.customerUserId}`)
  })

  it('records failures and reports exhaustion only once the limit is reached', async () => {
    const limiter = createPortalMfaFailureLimiter({ store, config: readPortalMfaFailureLimitConfig({ OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT: '3' }) })

    await expect(limiter.isExhausted(principal)).resolves.toBe(false)
    await limiter.recordFailure(principal)
    await limiter.recordFailure(principal)
    await expect(limiter.isExhausted(principal)).resolves.toBe(false)
    await limiter.recordFailure(principal)
    await expect(limiter.isExhausted(principal)).resolves.toBe(true)
    await limiter.recordFailure(principal)
    await expect(limiter.isExhausted(principal)).resolves.toBe(true)
    await expect(limiter.isExhausted(otherPrincipal)).resolves.toBe(false)
  })

  it('exhausts at the default limit of 10 failures', async () => {
    const limiter = createPortalMfaFailureLimiter({ store, config: readPortalMfaFailureLimitConfig({}) })

    for (let attempt = 0; attempt < 9; attempt += 1) await limiter.recordFailure(principal)
    await expect(limiter.isExhausted(principal)).resolves.toBe(false)
    await limiter.recordFailure(principal)
    await expect(limiter.isExhausted(principal)).resolves.toBe(true)
  })

  it('stays exhausted across new limiter instances until reset is called', async () => {
    const config = readPortalMfaFailureLimitConfig({ OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT: '2' })
    const first = createPortalMfaFailureLimiter({ store, config })
    await first.recordFailure(principal)
    await first.recordFailure(principal)

    const second = createPortalMfaFailureLimiter({ store, config })
    await expect(second.isExhausted(principal)).resolves.toBe(true)
    await second.reset(otherPrincipal)
    await expect(second.isExhausted(principal)).resolves.toBe(true)

    await second.reset(principal)
    await expect(second.isExhausted(principal)).resolves.toBe(false)
  })

  it('uses the cached platform rate limiter service by default', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(store)
    const limiter = createPortalMfaFailureLimiter({ config: readPortalMfaFailureLimitConfig({ OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT: '1' }) })

    await limiter.recordFailure(principal)

    await expect(limiter.isExhausted(principal)).resolves.toBe(true)
    expect(mockGetCachedRateLimiterService).toHaveBeenCalled()
  })

  it('is a no-op when no rate limiter service is available', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(null)
    const limiter = createPortalMfaFailureLimiter({ config: readPortalMfaFailureLimitConfig({}) })

    await expect(limiter.recordFailure(principal)).resolves.toBeUndefined()
    await expect(limiter.isExhausted(principal)).resolves.toBe(false)
    await expect(limiter.reset(principal)).resolves.toBeUndefined()
  })
})
