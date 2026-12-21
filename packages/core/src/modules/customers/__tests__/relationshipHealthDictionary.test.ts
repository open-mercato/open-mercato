import { asValue, createContainer } from 'awilix'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { GET } from '../api/dictionaries/[kind]/route'
import { resolveDictionaryRouteContext } from '../api/dictionaries/context'
import { CustomerDictionaryEntry } from '../data/entities'

jest.mock('../api/dictionaries/context', () => ({
  ...jest.requireActual<typeof import('../api/dictionaries/context')>('../api/dictionaries/context'),
  resolveDictionaryRouteContext: jest.fn(),
}))
jest.mock('../commands/settings', () => ({ loadCustomerSettings: jest.fn(async () => null) }))

function dictionaryFixture() {
  const tenantId = 'tenant'
  const organizationId = 'child'
  const em = { findOne: jest.fn(), find: jest.fn() }
  const cache = { get: jest.fn(), set: jest.fn() }
  const container = createContainer().register({
    rbacService: asValue({ userHasAllFeatures: jest.fn(async () => true) }),
  })
  jest.mocked(resolveDictionaryRouteContext).mockResolvedValue({
    tenantId, organizationId, em, cache, container,
    auth: { sub: 'user', tenantId, orgId: organizationId },
    readableOrganizationIds: [organizationId, 'sibling'],
    translate: (key: string, fallback?: string) => fallback ?? key,
  } as never)
  const request = new Request('http://localhost/api/customers/dictionaries/relationship_health?labels=base')
  const read = () => GET(request, { params: { kind: 'relationship_health' } })
  return { em, cache, read }
}

describe('relationship health dictionary reads', () => {
  it('uses the selected organization chain and inherits root entries unless overridden locally', async () => {
    const { em, read } = dictionaryFixture()
    em.findOne.mockResolvedValue({ ancestorIds: ['root', 'parent'] })
    em.find.mockResolvedValue([
      { organizationId: 'root', value: 'healthy', label: 'Healthy' },
      { organizationId: 'root', value: 'monitor', label: 'Monitor' },
      { organizationId: 'child', value: 'MONITOR', label: 'Watch' },
    ])
    const response = await read()
    expect(response.status).toBe(200)
    expect(em.findOne).toHaveBeenCalledWith(
      Organization, { id: 'child', tenant: 'tenant', deletedAt: null }, { fields: ['ancestorIds'] },
    )
    expect(em.find).toHaveBeenCalledWith(CustomerDictionaryEntry, {
      tenantId: 'tenant', kind: 'relationship_health', organizationId: { $in: ['child', 'parent', 'root'] },
    }, expect.anything())
    expect((await response.json()).items).toEqual([
      expect.objectContaining({ value: 'healthy', isInherited: true }),
      expect.objectContaining({ value: 'MONITOR', isInherited: false }),
    ])
  })

  it('rejects an inaccessible organization before reading entries or cache', async () => {
    const { em, cache, read } = dictionaryFixture()
    em.findOne.mockResolvedValue(null)
    expect((await read()).status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
    expect(cache.get).not.toHaveBeenCalled()
  })
})
