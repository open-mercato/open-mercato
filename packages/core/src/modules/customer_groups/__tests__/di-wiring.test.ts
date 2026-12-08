import { asFunction, asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { register } from '../di'
import type { CustomerGroupsService } from '../services/customerGroupsService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function buildContainer(): AppContainer {
  const container = createContainer<Record<string, unknown>>({ injectionMode: InjectionMode.CLASSIC }) as unknown as AppContainer
  container.register({
    em: asValue({} as EntityManager),
  })
  register(container)
  return container
}

function resolveTermsWithoutGroups(service: CustomerGroupsService) {
  return service.resolveTerms({ customerId: null, tenantId: TENANT_ID, groupIds: [], organizationId: ORG_ID })
}

describe('customer_groups DI wiring', () => {
  test('registers customerGroupsService with a resolveGroups method', () => {
    const customerGroupsService = buildContainer().resolve<{ resolveGroups: unknown }>('customerGroupsService')

    expect(typeof customerGroupsService.resolveGroups).toBe('function')
  })

  test('skips the base-currency fallback when currencies is not registered', async () => {
    const scope = buildContainer().createScope()

    const terms = await resolveTermsWithoutGroups(scope.resolve<CustomerGroupsService>('customerGroupsService'))

    expect(terms.termsCurrencyCode).toBeNull()
    expect(terms.sources.termsCurrencyCode).toBeNull()
  })

  test('uses a registered baseCurrencyService from the resolving scope', async () => {
    const resolveBaseCurrency = jest.fn(async () => ({ status: 'resolved', code: 'PLN' }))
    const scope = buildContainer().createScope()
    scope.register({ baseCurrencyService: asValue({ resolveBaseCurrency }) })

    const terms = await resolveTermsWithoutGroups(scope.resolve<CustomerGroupsService>('customerGroupsService'))

    expect(resolveBaseCurrency).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationIds: [ORG_ID] })
    expect(terms.termsCurrencyCode).toBe('PLN')
    expect(terms.sources.termsCurrencyCode).toBe('base_currency')
  })

  test('propagates a construction failure of a registered baseCurrencyService', () => {
    const scope = buildContainer().createScope()
    scope.register({
      baseCurrencyService: asFunction(() => {
        throw new Error('[internal] currencies misconfigured')
      }),
    })

    expect(() => scope.resolve('customerGroupsService')).toThrow('[internal] currencies misconfigured')
  })

  test('propagates a missing nested dependency of a registered baseCurrencyService', () => {
    const scope = buildContainer().createScope()
    scope.register({
      baseCurrencyService: asFunction((cradle: { missingCurrencyDependency: unknown }) => ({
        dependency: cradle.missingCurrencyDependency,
      })).proxy(),
    })

    expect(() => scope.resolve('customerGroupsService')).toThrow(/missingCurrencyDependency/)
  })
})
