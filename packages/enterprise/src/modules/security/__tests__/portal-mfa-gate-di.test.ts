import { asValue, createContainer, InjectionMode } from 'awilix'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY,
  resolveCustomerSecondFactorGate,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { register } from '../di'
import { metadata } from '../index'
import type { CustomerMfaPrincipalResolver } from '../services/CustomerMfaPrincipalResolver'
import { PortalMfaGate } from '../services/PortalMfaGate'

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/data/entities', () => ({
  CustomerUser: class CustomerUser {},
}))

describe('security DI: customerAuthSecondFactorGate', () => {
  it('resolves backoffice MFA when neither portal module has registered services', () => {
    registerModules([{ id: 'security', info: metadata }])
    expect(metadata).not.toHaveProperty('requires')
    const root = createContainer({ injectionMode: InjectionMode.CLASSIC }) as unknown as AppContainer
    root.register({ em: asValue({}) })
    register(root)
    const scope = root.createScope() as AppContainer
    expect(resolveCustomerSecondFactorGate(scope)).toBeNull()
    expect(scope.resolve('mfaService')).toBeDefined()
    expect(scope.resolve('mfaVerificationService')).toBeDefined()
    expect(scope.resolve<CustomerMfaPrincipalResolver>('customerMfaPrincipalResolver').isAvailable()).toBe(false)
  })

  it('registers PortalMfaGate under the customer_accounts gate key', () => {
    registerModules([{ id: 'security', info: metadata }, { id: 'customer_accounts' }, { id: 'portal' }])
    expect(CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY).toBe('customerAuthSecondFactorGate')
    const root = createContainer({ injectionMode: InjectionMode.CLASSIC }) as unknown as AppContainer
    root.register({ em: asValue({}) })
    register(root)
    const scope = root.createScope() as AppContainer

    const gate = resolveCustomerSecondFactorGate(scope)

    expect(gate).toBeInstanceOf(PortalMfaGate)
    expect(typeof gate?.evaluate).toBe('function')
  })
})
