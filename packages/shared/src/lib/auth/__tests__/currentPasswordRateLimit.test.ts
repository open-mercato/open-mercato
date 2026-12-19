import { asValue, createContainer } from 'awilix'
import { currentPasswordRateLimit } from '../currentPasswordRateLimit'
import { RateLimiterService } from '../../ratelimit/service'

const principal = { sub: 'user-fixture', tenantId: 'tenant-fixture' }
const translate = (_key: string, fallback: string) => fallback
const staffConfig = { keyPrefix: 'staff-current-password', points: 5, duration: 60, blockDuration: 60 }
const staffKey = 'tenant-fixture:user-fixture'

describe('current password rate limit', () => {
  let limiter: RateLimiterService
  let container: ReturnType<typeof createContainer>

  beforeEach(() => {
    limiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
    container = createContainer().register('rateLimiterService', asValue(limiter))
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    await limiter.destroy()
  })

  it('shares the staff budget through a tenant override and isolates other principals', async () => {
    await limiter.penalty(staffKey, staffConfig.points, staffConfig)
    const staff = currentPasswordRateLimit(container, 'staff', principal, translate)
    const scopedStaff = currentPasswordRateLimit(container, 'staff', {
      ...principal,
      tenantId: 'selected-tenant',
      actorTenantId: principal.tenantId,
    }, translate)
    const customer = currentPasswordRateLimit(container, 'customer', principal, translate)
    const otherTenant = currentPasswordRateLimit(container, 'staff', { ...principal, tenantId: 'other-tenant' }, translate)
    const otherUser = currentPasswordRateLimit(container, 'staff', { ...principal, sub: 'other-user' }, translate)

    expect((await staff.check())?.status).toBe(429)
    expect((await scopedStaff.check())?.status).toBe(429)
    expect(await customer.check()).toBeNull()
    expect(await otherTenant.check()).toBeNull()
    expect(await otherUser.check()).toBeNull()
  })

  it('clears the established counter on reset', async () => {
    const staff = currentPasswordRateLimit(container, 'staff', principal, translate)
    expect(await staff.check()).toBeNull()
    expect((await limiter.get(staffKey, staffConfig))?.remainingPoints).toBe(4)
    await staff.reset()
    expect(await limiter.get(staffKey, staffConfig)).toBeNull()
  })

  it('returns an unavailable response when the service cannot initialize', async () => {
    const staff = currentPasswordRateLimit(createContainer(), 'staff', principal, translate)
    const response = await staff.check()
    expect(response?.status).toBe(503)
    expect(response?.headers.get('Retry-After')).toBeNull()
  })

  it('retains the deployment-wide disable setting', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, RATE_LIMIT_ENABLED: 'false' })
    const resolve = jest.spyOn(container, 'resolve')
    const staff = currentPasswordRateLimit(container, 'staff', principal, translate)
    expect(await staff.check()).toBeNull()
    await staff.reset()
    expect(resolve).not.toHaveBeenCalled()
  })
})
