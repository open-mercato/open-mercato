const mockIsElevenLabsEnterpriseEnabled = jest.fn(() => true)
const mockEnsureElevenLabsRunnerRegistered = jest.fn()

jest.mock('../lib/enterprise', () => ({
  isElevenLabsEnterpriseEnabled: () => mockIsElevenLabsEnterpriseEnabled(),
}))

jest.mock('../lib/runtime-runner', () => ({
  ensureElevenLabsRunnerRegistered: () => mockEnsureElevenLabsRunnerRegistered(),
}))

import { createContainer } from 'awilix'
import {
  getProcessDiRegistrar,
  isProcessDiRegistrar,
  runProcessActivations,
} from '@open-mercato/shared/lib/di/process-registrar'
import defaultRegister, { register } from '../di'

describe('elevenlabs DI registration', () => {
  beforeEach(() => {
    mockIsElevenLabsEnterpriseEnabled.mockReset().mockReturnValue(true)
    mockEnsureElevenLabsRunnerRegistered.mockClear()
  })

  it('is marked as process-safe on both named and default exports and defers runner registration', () => {
    expect(defaultRegister).toBe(register)
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    const processRegister = getProcessDiRegistrar(register)
    expect(processRegister).not.toBeNull()

    processRegister!(root)
    expect(root.hasRegistration('elevenLabsHealthCheck')).toBe(true)
    expect(root.hasRegistration('elevenLabsClientFactory')).toBe(true)
    expect(root.hasRegistration('elevenLabsConversationsPrivacyHandler')).toBe(true)
    expect(mockEnsureElevenLabsRunnerRegistered).not.toHaveBeenCalled()

    runProcessActivations(root)
    expect(mockEnsureElevenLabsRunnerRegistered).toHaveBeenCalledTimes(1)
  })

  it('fails closed when enterprise modules are disabled', () => {
    mockIsElevenLabsEnterpriseEnabled.mockReturnValue(false)
    const root = createContainer()
    getProcessDiRegistrar(register)!(root)
    runProcessActivations(root)

    expect(root.hasRegistration('elevenLabsHealthCheck')).toBe(false)
    expect(mockEnsureElevenLabsRunnerRegistered).not.toHaveBeenCalled()
  })

  it('registers the runner immediately in legacy mode', () => {
    const container = createContainer()
    register(container)

    expect(container.hasRegistration('elevenLabsHealthCheck')).toBe(true)
    expect(mockEnsureElevenLabsRunnerRegistered).toHaveBeenCalledTimes(1)
  })
})
