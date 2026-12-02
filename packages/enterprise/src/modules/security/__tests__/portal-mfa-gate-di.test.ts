import { asValue, createContainer, InjectionMode } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY,
  resolveCustomerSecondFactorGate,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { register } from '../di'
import { PortalMfaGate } from '../services/PortalMfaGate'

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/data/entities', () => ({
  CustomerUser: class CustomerUser {},
}))

describe('security DI: customerAuthSecondFactorGate', () => {
  it('registers PortalMfaGate under the customer_accounts gate key', () => {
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
