/** @jest-environment node */
const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: jest.fn(() => false),
  isModuleEnabled: jest.fn(() => true),
}))

import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { resolveCustomerSessionUserId } from '../customerSession'

const mockedHasRegistry = hasEnabledModulesRegistry as jest.Mock
const mockedIsModuleEnabled = isModuleEnabled as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockedHasRegistry.mockReturnValue(false)
  mockedIsModuleEnabled.mockReturnValue(true)
})

describe('resolveCustomerSessionUserId — §8.4 customer session read', () => {
  it('returns the session subject of a valid customer session', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-1', type: 'customer' })
    const request = new Request('https://shop.example.com/api/cart/current')

    await expect(resolveCustomerSessionUserId(request)).resolves.toBe('customer-user-1')
    expect(mockGetCustomerAuthFromRequest).toHaveBeenCalledWith(request)
  })

  it('returns null when the request carries no valid customer session (anonymous, staff JWT, revoked or unvalidatable)', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)

    await expect(resolveCustomerSessionUserId(new Request('https://shop.example.com'))).resolves.toBeNull()
  })

  it('returns null without reading a session when there is no request', async () => {
    await expect(resolveCustomerSessionUserId(undefined)).resolves.toBeNull()
    await expect(resolveCustomerSessionUserId(null)).resolves.toBeNull()
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })

  it('returns null without reading a session when customer_accounts is disabled', async () => {
    mockedHasRegistry.mockReturnValue(true)
    mockedIsModuleEnabled.mockReturnValue(false)
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-1', type: 'customer' })

    await expect(resolveCustomerSessionUserId(new Request('https://shop.example.com'))).resolves.toBeNull()
    expect(mockedIsModuleEnabled).toHaveBeenCalledWith('customer_accounts')
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })

  it('reads the session when the module registry lists customer_accounts as enabled', async () => {
    mockedHasRegistry.mockReturnValue(true)
    mockedIsModuleEnabled.mockReturnValue(true)
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'customer-user-2', type: 'customer' })

    await expect(resolveCustomerSessionUserId(new Request('https://shop.example.com'))).resolves.toBe('customer-user-2')
  })
})
