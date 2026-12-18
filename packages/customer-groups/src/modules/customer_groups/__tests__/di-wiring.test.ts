import { asFunction, asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { register } from '../di'
import type { CustomerCreditService, CustomerCreditServiceFactory } from '../services/customerCreditService'
import type { CustomerGroupsService } from '../services/customerGroupsService'
import type {
  CustomerPurchaseApprovalServiceFactory,
} from '../services/customerPurchaseApprovalService'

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

  describe('customer credit keys', () => {
    const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
    const CREDIT_METHODS = [
      'checkCredit',
      'getAccountExposure',
      'getAccountExposures',
      'reserveCredit',
      'releaseCredit',
      'settleCredit',
      'adjustCredit',
      'linkCreditReservationToOrder',
    ]

    function emWithoutAccounts() {
      const findOne = jest.fn(async () => null)
      return { em: { findOne } as unknown as EntityManager, findOne }
    }

    function termsStub(): CustomerGroupsService & { resolveTerms: jest.Mock } {
      return {
        resolveGroups: jest.fn(),
        resolveTerms: jest.fn(async () => ({ allowPurchaseOnAccount: false })),
        resolveAssortmentScope: jest.fn(),
      } as unknown as CustomerGroupsService & { resolveTerms: jest.Mock }
    }

    function containerWithEm(em: EntityManager): AppContainer {
      const container = createContainer<Record<string, unknown>>({ injectionMode: InjectionMode.CLASSIC }) as unknown as AppContainer
      container.register({ em: asValue(em) })
      register(container)
      return container
    }

    const checkInput = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      buyer: { customerId: COMPANY_ID },
      amount: restoreMoney({ amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
    }

    test('resolves customerCreditService and customerCreditServiceFactory', () => {
      const scope = buildContainer().createScope()

      const service = scope.resolve<Record<string, unknown>>('customerCreditService')
      const factory = scope.resolve<CustomerCreditServiceFactory>('customerCreditServiceFactory')
      const bound = factory(emWithoutAccounts().em) as unknown as Record<string, unknown>

      for (const method of CREDIT_METHODS) {
        expect(typeof service[method]).toBe('function')
        expect(typeof bound[method]).toBe('function')
      }
      expect(typeof bound.drainPendingEvents).toBe('function')
    })

    test('registers both keys per scope', () => {
      const container = buildContainer()
      const first = container.createScope()
      const second = container.createScope()

      expect(first.resolve('customerCreditService')).toBe(first.resolve('customerCreditService'))
      expect(first.resolve('customerCreditService')).not.toBe(second.resolve('customerCreditService'))
      expect(first.resolve('customerCreditServiceFactory')).not.toBe(second.resolve('customerCreditServiceFactory'))
    })

    test('adds no credit method to customerGroupsService (G26)', () => {
      const customerGroupsService = buildContainer().createScope().resolve<Record<string, unknown>>('customerGroupsService')

      for (const method of [...CREDIT_METHODS, 'drainPendingEvents']) {
        expect(customerGroupsService[method]).toBeUndefined()
      }
    })

    test('the factory binds each service to the em it is given', async () => {
      const requestEm = emWithoutAccounts()
      const callerEm = emWithoutAccounts()
      const scope = containerWithEm(requestEm.em).createScope()
      scope.register({ customerGroupsService: asValue(termsStub()) })

      const factory = scope.resolve<CustomerCreditServiceFactory>('customerCreditServiceFactory')
      const check = await factory(callerEm.em).checkCredit(checkInput)

      expect(check.reason).toBe('not_permitted')
      expect(callerEm.findOne).toHaveBeenCalled()
      expect(requestEm.findOne).not.toHaveBeenCalled()
    })

    test('a customerGroupsService override in the scope is the one the credit service calls', async () => {
      const requestEm = emWithoutAccounts()
      const scope = containerWithEm(requestEm.em).createScope()
      const override = termsStub()
      scope.register({ customerGroupsService: asValue(override) })

      await scope.resolve<CustomerCreditService>('customerCreditService').checkCredit(checkInput)
      await scope.resolve<CustomerCreditServiceFactory>('customerCreditServiceFactory')(requestEm.em).checkCredit(checkInput)

      expect(override.resolveTerms).toHaveBeenCalledTimes(2)
      expect(override.resolveTerms).toHaveBeenCalledWith({ customerId: COMPANY_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    })
  })

  describe('customer purchase approval keys', () => {
    const APPROVAL_METHODS = ['requestApproval', 'getApproval', 'getActiveApprovalForSubject', 'withdrawApproval', 'decideApproval']

    test('resolves customerPurchaseApprovalService, its factory and the privacy handler per scope', () => {
      const container = buildContainer()
      const first = container.createScope()
      const second = container.createScope()

      const service = first.resolve<Record<string, unknown>>('customerPurchaseApprovalService')
      const bound = first.resolve<CustomerPurchaseApprovalServiceFactory>('customerPurchaseApprovalServiceFactory')(
        {} as EntityManager,
      ) as unknown as Record<string, unknown>

      for (const method of APPROVAL_METHODS) {
        expect(typeof service[method]).toBe('function')
        expect(typeof bound[method]).toBe('function')
      }
      expect(typeof bound.drainPendingEvents).toBe('function')
      expect(first.resolve('customerPurchaseApprovalService')).not.toBe(second.resolve('customerPurchaseApprovalService'))
      expect(typeof first.resolve<{ eraseSubject: unknown }>('customerPurchaseApprovalPrivacyHandler').eraseSubject).toBe('function')
    })

    test('adds no approval method to customerGroupsService', () => {
      const customerGroupsService = buildContainer().createScope().resolve<Record<string, unknown>>('customerGroupsService')
      for (const method of APPROVAL_METHODS) expect(customerGroupsService[method]).toBeUndefined()
    })
  })
})
