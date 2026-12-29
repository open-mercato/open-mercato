import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import * as rateLimitConfig from '@open-mercato/shared/lib/ratelimit/config'
import { ERROR_CODE_SHAPE } from '@open-mercato/shared/lib/telemetry/error-code'
import * as telemetryRuntime from '@open-mercato/shared/lib/telemetry/runtime'
import { consumeStartEmailBudget } from '../startEmailBudget'
import { consumeErrorEmailBudget } from '../errorEmailBudget'

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ on: jest.fn(), disconnect: jest.fn() })),
}))

describe('checkout error email budgets', () => {
  const scope = { email: 'Buyer@Example.com', linkId: 'link-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function containerFor(service: Pick<RateLimiterService, 'consume'>) {
    return { resolve: <T,>() => service as T }
  }

  function createLimiter() {
    return new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  }

  afterEach(() => {
    jest.restoreAllMocks()
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS
  })

  it('limits a normalized recipient across links and isolates tenant and organization budgets', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await consumeErrorEmailBudget(container, { ...scope, linkId: `link-${attempt}` })).toBe(true)
    }
    expect(await consumeErrorEmailBudget(container, { ...scope, email: ' buyer@example.com ', linkId: 'link-4' })).toBe(false)
    expect(await consumeErrorEmailBudget(container, { ...scope, tenantId: 'tenant-2' })).toBe(true)
    expect(await consumeErrorEmailBudget(container, { ...scope, organizationId: 'org-2' })).toBe(true)
  })

  it('limits a link across different recipients and allows another link', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < 100; attempt += 1) {
      expect(await consumeErrorEmailBudget(container, { ...scope, email: `buyer${attempt}@example.com` })).toBe(true)
    }
    expect(await consumeErrorEmailBudget(container, { ...scope, email: 'another@example.com' })).toBe(false)
    expect(await consumeErrorEmailBudget(container, { ...scope, email: 'another@example.com', linkId: 'link-2' })).toBe(true)
  })

  it('uses counters independent from the start email budget', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await consumeStartEmailBudget(container, scope)).toBe(true)
    }
    expect(await consumeStartEmailBudget(container, scope)).toBe(false)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await consumeErrorEmailBudget(container, scope)).toBe(true)
    }
    expect(await consumeErrorEmailBudget(container, scope)).toBe(false)
  })

  it('does not put recipient PII into limiter keys', async () => {
    const consume = jest.fn().mockResolvedValue({ allowed: true })
    await consumeErrorEmailBudget(containerFor({ consume }), scope)
    expect(consume.mock.calls[0][0]).toMatch(/^tenant-1:org-1:[a-f0-9]{64}$/)
    expect(consume.mock.calls[0][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-error-email-recipient' }))
    expect(consume.mock.calls[1][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-error-email-link' }))
    expect(JSON.stringify(consume.mock.calls)).not.toContain('example.com')
  })

  it('fails open when the limiter is degraded, throws, or is missing from DI', async () => {
    const reportErrorSpy = jest.spyOn(telemetryRuntime, 'reportTelemetryError')

    expect(await consumeErrorEmailBudget(
      containerFor({ consume: jest.fn().mockResolvedValue({ allowed: true, degraded: true }) }),
      scope,
    )).toBe(true)
    expect(await consumeErrorEmailBudget(
      containerFor({ consume: jest.fn().mockRejectedValue(new Error('redis offline')) }),
      scope,
    )).toBe(true)
    expect(await consumeErrorEmailBudget(
      { resolve: () => { throw new Error('missing rateLimiterService') } },
      scope,
    )).toBe(true)
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockImplementationOnce(() => {
      throw new Error('invalid strategy')
    })
    expect(await consumeErrorEmailBudget(
      containerFor({ consume: jest.fn().mockResolvedValue({ allowed: true }) }),
      scope,
    )).toBe(true)

    const reportedCodes = reportErrorSpy.mock.calls.map(([, ctx]) => ctx?.code)
    expect(reportedCodes).toEqual([
      'checkout.error_email_budget_consume_failed',
      'checkout.error_email_budget_resolver_unavailable',
      'checkout.error_email_budget_config_failed',
    ])
    for (const code of reportedCodes) {
      expect(code).toMatch(ERROR_CODE_SHAPE)
    }
  })

  it('fails open on a Redis configuration outage instead of blocking failure receipts', async () => {
    const config = { enabled: true, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    expect(await consumeErrorEmailBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)
  })

  it('honors an explicitly disabled global limiter', async () => {
    const config = { enabled: false, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    expect(await consumeErrorEmailBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)
  })

  it('reads configurable recipient and link limits from RATE_LIMIT_CHECKOUT_ERROR_EMAIL_* env vars', async () => {
    process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS = '2'
    process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS = '5'
    const container = containerFor(createLimiter())
    expect(await consumeErrorEmailBudget(container, scope)).toBe(true)
    expect(await consumeErrorEmailBudget(container, scope)).toBe(true)
    expect(await consumeErrorEmailBudget(container, scope)).toBe(false)
  })
})
