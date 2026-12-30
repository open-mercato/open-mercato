const mockRegisterDataSyncAdapter = jest.fn()
const mockEnsureFakeShopifyApiInstalled = jest.fn()
const mockShopifyDataSyncAdapter = { providerKey: 'shopify' }
const mockShopifyHealthCheck = { check: jest.fn() }

jest.mock('@open-mercato/core/modules/data_sync/lib/adapter-registry', () => ({
  registerDataSyncAdapter: (...args: unknown[]) => mockRegisterDataSyncAdapter(...args),
}))

jest.mock('../lib/adapter', () => ({
  shopifyDataSyncAdapter: mockShopifyDataSyncAdapter,
}))

jest.mock('../lib/fake-api', () => ({
  ensureFakeShopifyApiInstalled: (...args: unknown[]) => mockEnsureFakeShopifyApiInstalled(...args),
}))

jest.mock('../lib/health', () => ({
  shopifyHealthCheck: mockShopifyHealthCheck,
}))

import { createContainer } from 'awilix'
import {
  getProcessDiRegistrar,
  isProcessDiRegistrar,
  runProcessActivations,
} from '@open-mercato/shared/lib/di/process-registrar'
import { register } from '../di'

describe('sync_shopify DI registration', () => {
  beforeEach(() => {
    mockRegisterDataSyncAdapter.mockClear()
    mockEnsureFakeShopifyApiInstalled.mockClear()
  })

  it('is marked as process-safe and defers fake API and adapter registration to process activation', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    const processRegister = getProcessDiRegistrar(register)
    expect(processRegister).not.toBeNull()

    processRegister!(root)
    expect(root.hasRegistration('shopifyHealthCheck')).toBe(true)
    expect(root.resolve('shopifyHealthCheck')).toBe(mockShopifyHealthCheck)
    expect(mockEnsureFakeShopifyApiInstalled).not.toHaveBeenCalled()
    expect(mockRegisterDataSyncAdapter).not.toHaveBeenCalled()

    runProcessActivations(root)
    expect(mockEnsureFakeShopifyApiInstalled).toHaveBeenCalledTimes(1)
    expect(mockRegisterDataSyncAdapter).toHaveBeenCalledTimes(1)
    expect(mockRegisterDataSyncAdapter).toHaveBeenCalledWith(mockShopifyDataSyncAdapter)
  })

  it('runs fake API and adapter registration immediately in legacy mode', () => {
    const container = createContainer()
    register(container)

    expect(container.hasRegistration('shopifyHealthCheck')).toBe(true)
    expect(mockEnsureFakeShopifyApiInstalled).toHaveBeenCalledTimes(1)
    expect(mockRegisterDataSyncAdapter).toHaveBeenCalledTimes(1)
    expect(mockRegisterDataSyncAdapter).toHaveBeenCalledWith(mockShopifyDataSyncAdapter)
  })
})
