import { asValue, createContainer, InjectionMode } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { register } from '../di'
import { MfaService } from '../services/MfaService'
import { CustomerMfaPrincipalResolver } from '../services/CustomerMfaPrincipalResolver'

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/data/entities', () => ({
  CustomerUser: class CustomerUser {},
}))

describe('security DI: customerMfaPrincipalResolver', () => {
  it('registers the resolver and injects it into MfaService by name', () => {
    const root = createContainer({ injectionMode: InjectionMode.CLASSIC }) as unknown as AppContainer
    root.register({ em: asValue({}) })
    register(root)
    const scope = root.createScope() as AppContainer

    const resolver = scope.resolve<CustomerMfaPrincipalResolver>('customerMfaPrincipalResolver')
    expect(resolver).toBeInstanceOf(CustomerMfaPrincipalResolver)
    expect(resolver.isAvailable()).toBe(false)

    const mfaService = scope.resolve<MfaService>('mfaService')
    expect(mfaService).toBeInstanceOf(MfaService)
    const injected = (mfaService as unknown as { customerMfaPrincipalResolver: unknown }).customerMfaPrincipalResolver
    expect(injected).toBeInstanceOf(CustomerMfaPrincipalResolver)
  })
})
