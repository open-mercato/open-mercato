import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { register } from '../di'
import type { CustomerContactMatchService } from '../lib/contactMatch'

describe('customerContactMatchService DI registration', () => {
  it('is resolvable per scope and defaults to a fork of the scoped em', async () => {
    const root = createContainer() as unknown as AppContainer
    register(root)
    const forked = {} as EntityManager
    const em = { fork: jest.fn(() => forked) } as unknown as EntityManager
    const scope = root.createScope() as AppContainer
    scope.register({ em: asValue(em) })
    const service = tryResolve<CustomerContactMatchService>(scope, 'customerContactMatchService')
    expect(service).toBeDefined()
    expect(typeof service?.createMatchSession).toBe('function')
    expect(typeof service?.matchContacts).toBe('function')
    expect(typeof service?.filterLivePersonIds).toBe('function')
    expect(typeof service?.filterLiveCompanyIds).toBe('function')
    expect(typeof service?.describePeople).toBe('function')
    await expect(service?.filterLivePersonIds([], { tenantId: 't', organizationId: 'o' })).resolves.toEqual([])
    expect(em.fork).toHaveBeenCalledTimes(1)
    service?.createMatchSession({ tenantId: 't', organizationId: 'o' })
    expect(em.fork).toHaveBeenCalledTimes(1)
  })
})
