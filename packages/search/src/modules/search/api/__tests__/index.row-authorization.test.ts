import type { SearchEntityConfig, SearchResultVisibilityContext } from '@open-mercato/shared/modules/search'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import messagesConfig from '@open-mercato/core/modules/messages/search'
import salesConfig from '@open-mercato/core/modules/sales/search'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { SalesNote, SalesDocumentAddress } from '@open-mercato/core/modules/sales/data/entities'
import { GET } from '../index/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn(async () => container) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: null, filterIds: [ORG, OTHER_ORG] }),
}))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({ recordIndexerLog: jest.fn() }))
jest.mock('@open-mercato/core/modules/query_index/lib/coverage', () => ({ writeCoverageCounts: jest.fn() }))

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-000000000001'
const OTHER_ORG = '20000000-0000-4000-8000-000000000002'
const USER = '30000000-0000-4000-8000-000000000001'
const OTHER_USER = '30000000-0000-4000-8000-000000000002'
const ids = Array.from({ length: 6 }, (_, index) => `40000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
const configs = [...messagesConfig.entities, ...salesConfig.entities]
let extraConfig: SearchEntityConfig | undefined
let features: string[]
let entries: Array<{ entityId: string; recordId: string; tenantId: string; organizationId: string; presenter: { title: string }; extra: string }>
const listEntries = jest.fn(async () => entries)
const dispose = jest.fn(async () => undefined)
const container = {
  hasRegistration: (name: string) => ['searchIndexer', 'rbacService'].includes(name),
  resolve: (name: string) => {
    if (name === 'searchService') return { getStrategies: () => [{ id: 'vector', isAvailable: async () => true, listEntries }] }
    if (name === 'searchIndexer') return { getAllEntityConfigs: () => configs.map((config) => extraConfig?.entityId === config.entityId ? extraConfig : config), getEntityConfig: (entityId: string) => extraConfig?.entityId === entityId ? extraConfig : configs.find((config) => config.entityId === entityId) }
    if (name === 'em') return {}
    if (name === 'rbacService') {
      const acl = { features: ['messages.view', ...features], isSuperAdmin: false, organizations: [ORG, OTHER_ORG] }
      return { loadAcl: async () => acl, loadOrganizationAcls: async () => new Map([[ORG, acl], [OTHER_ORG, acl]]) }
    }
    throw new Error(`[internal] Unregistered test service ${name}`)
  },
  dispose,
}

beforeEach(() => {
  jest.clearAllMocks()
  extraConfig = undefined
  features = ['sales.orders.view']
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG, isSuperAdmin: false })
  entries = [
    ['messages:message', ids[0], ORG, 'allowed message'],
    ['messages:message', ids[1], ORG, 'denied private message'],
    ['messages:message', ids[2], OTHER_ORG, 'denied other organization'],
    ['sales:sales_note', ids[3], ORG, 'order note'],
    ['sales:sales_note', ids[4], ORG, 'quote note'],
    ['sales:sales_document_address', ids[5], ORG, 'quote address'],
  ].map(([entityId, recordId, organizationId, title]) => ({ entityId, recordId, tenantId: TENANT, organizationId, presenter: { title }, extra: 'original entry payload' }))
  ;(findWithDecryption as jest.Mock).mockImplementation(async (_em, entity) => {
    if (entity === Message) return [
      { id: ids[0], tenantId: TENANT, organizationId: ORG, senderUserId: USER },
      { id: ids[1], tenantId: TENANT, organizationId: ORG, senderUserId: OTHER_USER },
      { id: ids[2], tenantId: TENANT, organizationId: OTHER_ORG, senderUserId: USER },
    ]
    if (entity === MessageRecipient) return []
    if (entity === SalesNote) return [
      { id: ids[3], tenantId: TENANT, organizationId: ORG, contextType: 'order' },
      { id: ids[4], tenantId: TENANT, organizationId: ORG, contextType: 'quote' },
    ]
    if (entity === SalesDocumentAddress) return [{ id: ids[5], tenantId: TENANT, organizationId: ORG, documentKind: 'quote' }]
    return []
  })
})

it.each([false, true])('serializes only original readable messages, including superadmin=%s', async (isSuperAdmin) => {
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG, isSuperAdmin })
  const response = await GET(new Request('http://localhost/api/search/index?limit=6&offset=2'))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ entries: [entries[0], entries[3]], limit: 6, offset: 2 })
  expect(listEntries).toHaveBeenCalledWith(expect.objectContaining({ limit: 6, offset: 2 }))
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('filters polymorphic notes and addresses by live quote-only grants', async () => {
  features = ['sales.quotes.view']
  const response = await GET(new Request('http://localhost/api/search/index'))
  expect(await response.json()).toEqual({ entries: [entries[0], entries[4], entries[5]], limit: 50, offset: 0 })
})

it('drops only the entity whose visibility hook fails', async () => {
  extraConfig = { entityId: 'messages:message', aclFeatures: ['messages.view'], filterResults: () => { throw new Error('[internal] Test hook failure') } }
  const response = await GET(new Request('http://localhost/api/search/index'))
  expect(await response.json()).toEqual({ entries: [entries[3]], limit: 50, offset: 0 })
})

it('rejects forged replacement results from a row hook', async () => {
  extraConfig = { entityId: 'messages:message', aclFeatures: ['messages.view'], filterResults: ({ results }: SearchResultVisibilityContext) => results.map((result) => ({ ...result })) }
  const response = await GET(new Request('http://localhost/api/search/index'))
  expect(await response.json()).toEqual({ entries: [entries[3]], limit: 50, offset: 0 })
})
