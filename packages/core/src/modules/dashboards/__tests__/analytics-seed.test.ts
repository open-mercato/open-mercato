import type { EntityManager } from '@mikro-orm/postgresql'
import { getAnalyticsModuleConfigs, registerAnalyticsModuleConfigs } from '@open-mercato/shared/modules/analytics'
import { seedAnalyticsData } from '../seed/analytics'

const original = getAnalyticsModuleConfigs()

afterEach(() => registerAnalyticsModuleConfigs(original))

it('keeps the legacy seed entry point available when there is no business data provider', async () => {
  registerAnalyticsModuleConfigs([])
  const em = {} as EntityManager
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  await expect(seedAnalyticsData(em, scope)).resolves.toEqual({ orders: 0, customers: 0, products: 0, deals: 0 })
})

it('delegates the legacy seed to enabled module example data', async () => {
  const totals = { orders: 5, customers: 2, products: 3, deals: 1 }
  const seed = jest.fn().mockResolvedValue(totals)
  registerAnalyticsModuleConfigs([
    { entities: [], exampleData: { id: 'dashboards.analytics', seed, debug: jest.fn() } },
  ])
  const em = {} as EntityManager
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const options = { months: 3 }
  await expect(seedAnalyticsData(em, scope, options)).resolves.toEqual(totals)
  expect(seed).toHaveBeenCalledWith(em, scope, options)
})
