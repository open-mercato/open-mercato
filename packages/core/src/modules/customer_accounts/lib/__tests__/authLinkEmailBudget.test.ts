/** @jest-environment node */
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitGlobalConfig } from '@open-mercato/shared/lib/ratelimit/types'
import {
  consumeCustomerAuthLinkEmailBudget,
  customerMagicLinkEmailBudgetConfig,
  customerPasswordResetEmailBudgetConfig,
} from '../authLinkEmailBudget'

function containerFor(rateLimiterService: unknown) {
  return {
    resolve: jest.fn((name: string) => (name === 'rateLimiterService' ? rateLimiterService : null)),
  }
}

describe('consumeCustomerAuthLinkEmailBudget', () => {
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

  it.each([
    ['password-reset', customerPasswordResetEmailBudgetConfig] as const,
    ['magic-link', customerMagicLinkEmailBudgetConfig] as const,
  ])('caps repeated %s emails per tenant+recipient and isolates other recipients and tenants', async (kind, config) => {
    const service = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: `customer-${kind}-email-test`,
      trustProxyDepth: 1,
    })
    const container = containerFor(service)
    try {
      for (let i = 0; i < config.points; i += 1) {
        expect(await consumeCustomerAuthLinkEmailBudget(container, kind, {
          email: 'Buyer@Example.com',
          tenantId: 'tenant-1',
        })).toBe(true)
      }
      expect(await consumeCustomerAuthLinkEmailBudget(container, kind, {
        email: '  buyer@example.com ',
        tenantId: 'tenant-1',
      })).toBe(false)
      expect(await consumeCustomerAuthLinkEmailBudget(container, kind, {
        email: 'other@example.com',
        tenantId: 'tenant-1',
      })).toBe(true)
      expect(await consumeCustomerAuthLinkEmailBudget(container, kind, {
        email: 'buyer@example.com',
        tenantId: 'tenant-2',
      })).toBe(true)
      expect(config.blockDuration).toBeUndefined()
    } finally {
      await service.destroy()
    }
  })

  it('keeps password-reset and magic-link budgets isolated for the same recipient', async () => {
    const service = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'customer-isolated-kinds',
      trustProxyDepth: 1,
    })
    const container = containerFor(service)
    try {
      for (let i = 0; i < customerPasswordResetEmailBudgetConfig.points; i += 1) {
        expect(await consumeCustomerAuthLinkEmailBudget(container, 'password-reset', {
          email: 'buyer@example.com',
          tenantId: 'tenant-1',
        })).toBe(true)
      }
      expect(await consumeCustomerAuthLinkEmailBudget(container, 'password-reset', {
        email: 'buyer@example.com',
        tenantId: 'tenant-1',
      })).toBe(false)
      expect(await consumeCustomerAuthLinkEmailBudget(container, 'magic-link', {
        email: 'buyer@example.com',
        tenantId: 'tenant-1',
      })).toBe(true)
    } finally {
      await service.destroy()
    }
  })

  it('uses keyed tenant+email hash and fails closed on degraded shared limiter', async () => {
    const expectedKey = `tenant-1:${hashForLookup('buyer@example.com')}`
    const consume = jest.fn()
      .mockResolvedValueOnce({ allowed: true, remainingPoints: 4, msBeforeNext: 0, consumedPoints: 1 })
      .mockResolvedValueOnce({ allowed: true, remainingPoints: 5, msBeforeNext: 0, consumedPoints: 0, degraded: true })

    expect(await consumeCustomerAuthLinkEmailBudget(containerFor({ consume, sharedEnabled: true }), 'magic-link', {
      email: ' Buyer@Example.COM ',
      tenantId: 'tenant-1',
    })).toBe(true)
    expect(consume).toHaveBeenCalledWith(expectedKey, expect.objectContaining({
      keyPrefix: customerMagicLinkEmailBudgetConfig.keyPrefix,
      requireShared: true,
    }))

    await expect(consumeCustomerAuthLinkEmailBudget(containerFor({ consume, sharedEnabled: true }), 'magic-link', {
      email: 'buyer@example.com',
      tenantId: 'tenant-1',
    })).rejects.toThrow('budget is unavailable')
  })

  it('throws when redis strategy is configured without a shared store', async () => {
    process.env.RATE_LIMIT_STRATEGY = 'redis'
    const config: RateLimitGlobalConfig = {
      enabled: true,
      strategy: 'redis',
      keyPrefix: 'test',
      trustProxyDepth: 1,
    }
    const service = new RateLimiterService(config)
    try {
      await expect(consumeCustomerAuthLinkEmailBudget(containerFor(service), 'password-reset', {
        email: 'buyer@example.com',
        tenantId: 'tenant-1',
      })).rejects.toThrow('budget is unavailable')
    } finally {
      await service.destroy()
    }
  })

  it('throws when OM_RATE_LIMIT_PROVIDER is configured and rateLimiterService is unregistered', async () => {
    process.env.OM_RATE_LIMIT_PROVIDER = 'open-mercato/upstash'

    await expect(consumeCustomerAuthLinkEmailBudget(containerFor(null), 'password-reset', {
      email: 'buyer@example.com',
      tenantId: 'tenant-1',
    })).rejects.toThrow('budget is unavailable')
  })
})
