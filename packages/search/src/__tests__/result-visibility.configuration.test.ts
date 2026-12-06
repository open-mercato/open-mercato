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

it('keeps the partial matches a viewer may see when the only full match is hidden from them (#11484)', async () => {
  const hiddenMessage: SearchResult = { entityId: 'messages:message', recordId: 'message-1', score: 1, source: 'mock' }
  const partialPeople: SearchResult[] = [
    { entityId: 'customers:customer_person_profile', recordId: 'person-1', score: 0.5, source: 'mock', partialMatch: true },
    { entityId: 'customers:customer_person_profile', recordId: 'person-2', score: 0.5, source: 'mock', partialMatch: true },
  ]
  const hideMessages = ({ results }: { results: SearchResult[] }) => results.filter((entry) => entry.entityId !== 'messages:message')
  const service = new SearchService({
    strategies: [{ id: 'mock', name: 'Mock strategy', priority: 1, isAvailable: async () => true, ensureReady: async () => undefined, search: async () => [hiddenMessage, ...partialPeople], index: async () => undefined, delete: async () => undefined }],
    defaultStrategies: ['mock'],
    resolveResultFilter: (resultEntityId) => (resultEntityId === 'messages:message' ? hideMessages : undefined),
  })

  const visible = await service.search('acme invoice', options)

  expect(visible.map((entry) => entry.recordId).sort()).toEqual(['person-1', 'person-2'])
  expect(visible.every((entry) => entry.partialMatch === true)).toBe(true)
})

it('drops partial matches when a visible full match survives the filters (#11484)', async () => {
  const fullPerson: SearchResult = { entityId: 'customers:customer_person_profile', recordId: 'person-full', score: 1, source: 'mock' }
  const partialPerson: SearchResult = { entityId: 'customers:customer_person_profile', recordId: 'person-partial', score: 0.5, source: 'mock', partialMatch: true }
  const service = new SearchService({
    strategies: [{ id: 'mock', name: 'Mock strategy', priority: 1, isAvailable: async () => true, ensureReady: async () => undefined, search: async () => [fullPerson, partialPerson], index: async () => undefined, delete: async () => undefined }],
    defaultStrategies: ['mock'],
  })

  expect((await service.search('acme invoice', options)).map((entry) => entry.recordId)).toEqual(['person-full'])
})
