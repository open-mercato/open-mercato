import { createContainer } from 'awilix'
import {
  getProcessDiRegistrar,
  isProcessDiRegistrar,
  runProcessActivations,
} from '@open-mercato/shared/lib/di/process-registrar'
import {
  clearChannelAdapters,
  hasChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/registry'
import { register } from '../di'

describe('channel_ms365 DI registration', () => {
  beforeEach(() => {
    clearChannelAdapters()
  })

  afterEach(() => {
    clearChannelAdapters()
  })

  it('is marked as a process-safe registrar and defers global adapter registration to process activation', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    const processRegister = getProcessDiRegistrar(register)
    expect(processRegister).not.toBeNull()

    processRegister!(root)
    expect(root.hasRegistration('channelMs365Adapter')).toBe(true)
    expect(root.hasRegistration('channelMs365HealthCheck')).toBe(true)
    expect(hasChannelAdapter('ms365')).toBe(false)

    runProcessActivations(root)
    expect(hasChannelAdapter('ms365')).toBe(true)
  })

  it('registers the adapter immediately in legacy mode', () => {
    const container = createContainer()
    register(container)

    expect(container.hasRegistration('channelMs365Adapter')).toBe(true)
    expect(container.hasRegistration('channelMs365HealthCheck')).toBe(true)
    expect(hasChannelAdapter('ms365')).toBe(true)
  })
})
