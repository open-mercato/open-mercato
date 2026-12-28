import { runRateLimitStoreConformanceSuite } from '@open-mercato/shared/lib/ratelimit/conformance'
import {
  MEMORY_RATE_LIMIT_PROVIDER_ID,
  createMemoryRateLimitStore,
  createMemoryRateLimiter,
  memoryRateLimitProvider,
  memoryRateLimitProviderRegistration,
} from '../index'

describe('@open-mercato/rate-limit-provider-memory', () => {
  it('passes the full OSS v1 conformance suite', async () => {
    const store = createMemoryRateLimitStore({ keyPrefix: 'test-mem' })
    const summary = await runRateLimitStoreConformanceSuite(store, {
      shortWindowSec: 1,
      expiryGraceMs: 120,
    })
    expect(summary.failed).toBe(0)
    expect(summary.passed).toBe(summary.cases.length)
    await store.close()
  })

  it('creates stock RateLimiterMemory instances and exposes default registration metadata', async () => {
    const limiter = createMemoryRateLimiter({ keyPrefix: 'stock', points: 2, duration: 60 })
    const res = await limiter.consume('user-1', 1)
    expect(res.consumedPoints).toBe(1)
    expect(res.remainingPoints).toBe(1)

    const reg = memoryRateLimitProviderRegistration()
    expect(reg.id).toBe(MEMORY_RATE_LIMIT_PROVIDER_ID)
    expect(await reg.load()).toBe(memoryRateLimitProvider)
    expect(memoryRateLimitProvider.capability()).toEqual({ placement: 'local' })
  })
})
