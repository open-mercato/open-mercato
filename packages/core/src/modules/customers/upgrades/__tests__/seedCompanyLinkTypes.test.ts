import type { EntityManager } from '@mikro-orm/postgresql'
import { createContainer } from 'awilix'
import { seedDefaultCompanyLinkTypes } from '../../lib/companyLinks'
import action from '../0.12.0-seed-company-link-types'

jest.mock('../../lib/companyLinks', () => ({
  seedDefaultCompanyLinkTypes: jest.fn(),
}))

const scope = { tenantId: 'tenant', organizationId: 'organization' }

describe('company relationship types upgrade action', () => {
  beforeEach(() => {
    jest.resetAllMocks()
  })

  it('is an organization-scoped 0.12.0 action owned by customers', () => {
    expect(action).toEqual(expect.objectContaining({ id: 'customers.seed-company-link-types', version: '0.12.0' }))
    expect(action.scope ?? 'organization').toBe('organization')
    expect(action.down).toBeUndefined()
  })

  it('seeds the default relationship types in the selected organization', async () => {
    const em = {} as EntityManager
    jest.mocked(seedDefaultCompanyLinkTypes).mockResolvedValue(1)
    await action.run({ ...scope, em, container: createContainer() })
    expect(seedDefaultCompanyLinkTypes).toHaveBeenCalledTimes(1)
    expect(seedDefaultCompanyLinkTypes).toHaveBeenCalledWith(em, scope)
  })

  it('propagates a failed seed so the runner leaves the action pending', async () => {
    jest.mocked(seedDefaultCompanyLinkTypes).mockRejectedValue(new Error('[internal] seed failed'))
    await expect(action.run({ ...scope, em: {} as EntityManager, container: createContainer() })).rejects.toThrow('seed failed')
  })
})
