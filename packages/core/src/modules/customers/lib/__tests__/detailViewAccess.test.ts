import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { callerCanViewDealTitles, resolveCustomerDetailView } from '../detailViewAccess'

describe('resolveCustomerDetailView', () => {
  const scope = { tenantId: 'tenant', organizationId: 'org' }

  it('applies the scoped grant list independently to aliases and related records', async () => {
    const getGrantedFeatures = jest.fn(async () => ['customers.activities.*'])
    const request = new Request('https://example.invalid/?include=Notes,ADDRESSES,deals&include=tasks')
    const { view, include, cacheAccess } = await resolveCustomerDetailView(
      { getGrantedFeatures }, 'api_key:reader', scope, request,
    )

    expect(getGrantedFeatures).toHaveBeenCalledTimes(1)
    expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:reader', scope)
    expect(include).toEqual(new Set(['addresses', 'comments']))
    expect(view).toEqual({ activities: true, deals: false, interactions: false, people: false })
    expect(cacheAccess).toBe('activities')
  })

  it('allows legacy aliases with their matching view permissions', async () => {
    const getGrantedFeatures = jest.fn(async () => ['customers.*'])
    const request = new Request('https://example.invalid/?include=notes,tasks,people,unknown')
    const { include } = await resolveCustomerDetailView({ getGrantedFeatures }, 'user', scope, request)

    expect(include).toEqual(new Set(['comments', 'people', 'todos']))
  })
})

describe('callerCanViewDealTitles', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

  it('fails closed when rbac is missing or the actor is absent', async () => {
    const container = { resolve: jest.fn(() => undefined) }
    await expect(callerCanViewDealTitles(container, { sub: 'user-1' }, scope)).resolves.toBe(false)
    await expect(callerCanViewDealTitles(container, null, scope)).resolves.toBe(false)
  })

  it('asks rbacService.userHasAllFeatures for customers.deals.view', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const container = { resolve: jest.fn(() => ({ userHasAllFeatures })) }

    await expect(callerCanViewDealTitles(container, { sub: 'user-1' }, scope)).resolves.toBe(true)
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.deals.view'], scope)
  })

  it('normalizes a keyId-only fallback with the api_key: prefix', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const container = { resolve: jest.fn(() => ({ userHasAllFeatures })) }

    await expect(callerCanViewDealTitles(container, { keyId: 'key-123' }, scope)).resolves.toBe(true)
    expect(userHasAllFeatures).toHaveBeenCalledWith('api_key:key-123', ['customers.deals.view'], scope)
  })

  it('reports telemetry errors and fails closed when rbac lookup throws', async () => {
    const reportError = jest.fn()
    const unregister = registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    try {
      const boom = new Error('rbac unavailable')
      const container = { resolve: jest.fn(() => ({ userHasAllFeatures: jest.fn(async () => { throw boom }) })) }

      await expect(callerCanViewDealTitles(container, { sub: 'user-1' }, scope)).resolves.toBe(false)
      expect(reportError).toHaveBeenCalledWith(boom, {
        module: 'customers',
        code: 'customers.deal_title_access_check_failed',
      })
    } finally {
      unregister()
    }
  })
})
