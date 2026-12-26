/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  buildCustomFieldFiltersFromQuery: jest.fn(async () => ({})),
}))

const LINKED_ID = 'a1111111-1111-4111-8111-111111111111'
const ctx: CrudCtx = {
  container: createContainer().register({
    em: asValue({}),
    rbacService: asValue({ userHasAllFeatures: async () => true }),
  }),
  auth: { sub: 'viewer', tenantId: 'tenant', orgId: 'org' },
  selectedOrganizationId: 'org',
  organizationScope: null,
  organizationIds: ['org'],
}

type ListOptions = NonNullable<Parameters<typeof makeCrudRoute>[0]['list']>

function listOptionsOf(routeModule: string): ListOptions {
  const calls = jest.mocked(makeCrudRoute).mock.calls
  const options = calls[calls.length - 1]?.[0]
  if (!options?.list?.buildFilters) throw new Error(`[internal] ${routeModule} registered no list.buildFilters`)
  return options.list
}

let people: ListOptions
let companies: ListOptions

beforeAll(async () => {
  await import('../people/route')
  people = listOptionsOf('people')
  await import('../companies/route')
  companies = listOptionsOf('companies')
})

beforeEach(() => {
  jest.mocked(findWithDecryption).mockReset()
})

const cases = [
  ['people', () => people, 'excludeLinkedCompanyId'],
  ['people', () => people, 'excludeLinkedDealId'],
  ['companies', () => companies, 'excludeLinkedPersonId'],
  ['companies', () => companies, 'excludeLinkedDealId'],
] as const

describe('customers list exclusion lookups during a key outage (D37)', () => {
  it.each(cases)('%s %s rethrows EncryptionUnavailableError instead of returning the unfiltered list', async (_route, list, param) => {
    const unavailable = new EncryptionUnavailableError()
    jest.mocked(findWithDecryption).mockRejectedValue(unavailable)
    const options = list()

    await expect(options.buildFilters!(options.schema.parse({ [param]: LINKED_ID }), ctx)).rejects.toBe(unavailable)
  })

  it.each(cases)('%s %s still falls back to the base result set on another error', async (_route, list, param) => {
    jest.mocked(findWithDecryption).mockRejectedValue(new Error('db down'))
    const options = list()

    await expect(options.buildFilters!(options.schema.parse({ [param]: LINKED_ID }), ctx)).resolves.toEqual(expect.any(Object))
  })
})
