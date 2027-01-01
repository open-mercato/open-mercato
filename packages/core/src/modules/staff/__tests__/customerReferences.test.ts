import type { EntityManager } from '@mikro-orm/postgresql'
import { customerReferenceRoutes } from '@open-mercato/core/helpers/customerReferences'
import { readCustomerReferences } from '../lib/customerReferences'

const mockModuleEnabled = jest.fn()
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => true,
  isModuleEnabled: (moduleId: string) => mockModuleEnabled(moduleId),
}))
const em = {} as EntityManager
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const query = { ids: ['one'] }

beforeEach(() => {
  mockModuleEnabled.mockReset().mockReturnValue(true)
})

it('skips customer lookups for disabled or missing providers', async () => {
  const container = { resolve: jest.fn() }
  mockModuleEnabled.mockReturnValueOnce(false)
  await expect(readCustomerReferences(container, em, scope, query)).resolves.toEqual([])
  expect(mockModuleEnabled).toHaveBeenCalledWith('customers')
  expect(container.resolve).not.toHaveBeenCalled()
  await expect(readCustomerReferences(container, em, scope, query)).resolves.toEqual([])
  expect(container.resolve).toHaveBeenCalledWith('core.customerDisplayReferences', { allowUnregistered: true })
})

it('restricts an enabled provider to the scoped entity manager and requested IDs', async () => {
  const read = jest.fn().mockResolvedValue([{ id: 'one', displayName: 'Example' }])
  const context = { ...scope, auth: { sub: 'private' } }
  await expect(readCustomerReferences({ resolve: () => read }, em, context, query)).resolves.toEqual([
    { id: 'one', displayName: 'Example' },
  ])
  expect(read).toHaveBeenCalledWith(em, scope, query)
})

it('surfaces provider construction errors instead of treating them as missing data', async () => {
  const container = { resolve: () => { throw new Error('registration failed') } }
  await expect(readCustomerReferences(container, em, scope, query)).rejects.toThrow('registration failed')
})

it.each([['company', 'companies'], ['person', 'people']] as const)('uses the %s resource for all reference routes', (kind, resource) => {
  const routes = customerReferenceRoutes(kind)
  expect(routes.resource).toBe(`customers/${resource}`)
  expect(routes.detail('one/two')).toBe(`/backend/customers/${resource}/one%2Ftwo`)
  expect(routes.list(new URLSearchParams({ search: 'A & B' }))).toBe(`/api/customers/${resource}?search=A+%26+B`)
})
