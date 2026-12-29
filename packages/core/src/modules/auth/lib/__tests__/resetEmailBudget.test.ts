/** @jest-environment node */
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitGlobalConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import {
  consumeStaffResetEmailBudget,
  staffResetEmailBudgetConfig,
} from '../resetEmailBudget'

function containerFor(rateLimiterService: unknown) {
  return {
    resolve: jest.fn((name: string) => (name === 'rateLimiterService' ? rateLimiterService : null)),
  }
}

describe('consumeStaffResetEmailBudget', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_STRATEGY: 'memory',
      OM_RATE_LIMIT_PROVIDER: undefined,
    }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('caps repeated reset emails per normalized recipient address and isolates other recipients', async () => {
    const service = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'staff-reset-email-test',
      trustProxyDepth: 1,
    })
    const container = containerFor(service)
    try {
      for (let i = 0; i < staffResetEmailBudgetConfig.points; i += 1) {
        expect(await consumeStaffResetEmailBudget(container, { email: 'Staff@Example.com' })).toBe(true)
      }
      expect(await consumeStaffResetEmailBudget(container, { email: '  staff@example.com ' })).toBe(false)
      expect(await consumeStaffResetEmailBudget(container, { email: 'other@example.com' })).toBe(true)
    } finally {
      await service.destroy()
    }
  })

  it('uses keyed computeEmailHash before storing rate-limit keys', async () => {
    const consume = jest.fn().mockResolvedValue({ allowed: true, remainingPoints: 4, msBeforeNext: 0, consumedPoints: 1 })
    const expectedHash = computeEmailHash('staff@example.com')

    expect(await consumeStaffResetEmailBudget(containerFor({ consume, sharedEnabled: false }), {
      email: ' Staff@Example.COM ',
    })).toBe(true)

    expect(consume).toHaveBeenCalledWith(expectedHash, expect.objectContaining({
      keyPrefix: staffResetEmailBudgetConfig.keyPrefix,
      requireShared: false,
    }))
    expect(staffResetEmailBudgetConfig.blockDuration).toBeUndefined()
  })

  it('throws when the limiter reports a degraded shared store', async () => {
    const consume = jest.fn().mockResolvedValue({
      allowed: true,
      remainingPoints: 5,
      msBeforeNext: 0,
      consumedPoints: 0,
      degraded: true,
    })

    await expect(consumeStaffResetEmailBudget(containerFor({ consume, sharedEnabled: true }), {
      email: 'staff@example.com',
    })).rejects.toThrow('budget is unavailable')
  })

  it('throws when redis strategy is enabled without a shared rate limiter', async () => {
    process.env.RATE_LIMIT_STRATEGY = 'redis'
    const config: RateLimitGlobalConfig = {
      enabled: true,
      strategy: 'redis',
      keyPrefix: 'test',
      trustProxyDepth: 1,
    }
    const service = new RateLimiterService(config)
    try {
      await expect(consumeStaffResetEmailBudget(containerFor(service), {
        email: 'staff@example.com',
      })).rejects.toThrow('budget is unavailable')
    } finally {
      await service.destroy()
    }
  })

  it('throws when OM_RATE_LIMIT_PROVIDER is configured and rateLimiterService is unregistered', async () => {
    process.env.OM_RATE_LIMIT_PROVIDER = 'open-mercato/upstash'

    await expect(consumeStaffResetEmailBudget(containerFor(null), {
      email: 'staff@example.com',
    })).rejects.toThrow('budget is unavailable')
  })

  it('returns true when no rate limiter service is registered in non-shared memory mode', async () => {
    expect(await consumeStaffResetEmailBudget(containerFor(null), { email: 'staff@example.com' })).toBe(true)
  })
})
