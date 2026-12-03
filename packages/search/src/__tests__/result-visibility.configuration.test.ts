import type { SearchEntityConfig, SearchResult } from '../types'
import { SearchService } from '../service'
import { filterResultsByVisibility, resolveConfiguredResultFilter } from '../lib/result-visibility'

const entityId = 'sales:sales_note'
const result: SearchResult = { entityId, recordId: 'record-1', score: 1, source: 'mock' }
const options = { tenantId: 'tenant-1', viewer: { auth: { sub: 'admin', isSuperAdmin: true } } }

it.each([
  { aclFeaturesMode: 'any', aclFeatures: ['sales.orders.view'] },
  { aclFeaturesMode: 'any', aclFeatures: [], filterResults: ({ results }: { results: SearchResult[] }) => results },
  { aclFeaturesMode: 'any', aclFeatures: ['sales.orders.view'], filterResults: true },
  { aclFeaturesMode: 'unknown', aclFeatures: ['sales.orders.view'] },
    { aclFeaturesMode: null, aclFeatures: ['sales.orders.view'] },
    { aclFeaturesMode: 'any', aclFeatures: 'sales.orders.view', filterResults: ({ results }: { results: unknown[] }) => results },
])('denies invalid configuration even when coarse narrowing is skipped: %j', async (invalidConfig) => {
  const config = { entityId, ...invalidConfig } as unknown as SearchEntityConfig
  const service = new SearchService({
    strategies: [{ id: 'mock', name: 'Mock strategy', priority: 1, isAvailable: async () => true, ensureReady: async () => undefined, search: async () => [result], index: async () => undefined, delete: async () => undefined }],
    defaultStrategies: ['mock'],
    resolveResultFilter: () => resolveConfiguredResultFilter(config),
  })
  expect(await service.search('example', options)).toEqual([])
})

it('fails closed without a viewer while preserving legacy configurations without a hook', async () => {
  const config: SearchEntityConfig = { entityId, filterResults: ({ results }) => results }
  expect(await filterResultsByVisibility([result], { tenantId: 'tenant-1' }, () => resolveConfiguredResultFilter(config))).toEqual([])
  expect(await filterResultsByVisibility([result], { tenantId: 'tenant-1' }, () => resolveConfiguredResultFilter(undefined))).toEqual([result])
})


it('keeps a valid any-mode result for a superadmin after the row hook runs', async () => {
  const filterResults = jest.fn(({ results }: { results: SearchResult[] }) => results)
  const config: SearchEntityConfig = { entityId, aclFeaturesMode: 'any', aclFeatures: ['sales.orders.view'], filterResults }
  const service = new SearchService({
    strategies: [{ id: 'mock', name: 'Mock strategy', priority: 1, isAvailable: async () => true, ensureReady: async () => undefined, search: async () => [result], index: async () => undefined, delete: async () => undefined }],
    defaultStrategies: ['mock'],
    resolveResultFilter: () => resolveConfiguredResultFilter(config),
  })
  expect(await service.search('example', options)).toMatchObject([{ entityId, recordId: 'record-1' }])
  expect(filterResults).toHaveBeenCalledTimes(1)
})
