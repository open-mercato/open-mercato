import { createContainer } from 'awilix'
import { getProcessDiRegistrar, runProcessActivations } from '@open-mercato/shared/lib/di/process-registrar'
import {
  getChannelAdapter,
  hasChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getSystemEmailProviderConfigResolver } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { register } from '../di'
import { getMailkubeChannelAdapter } from '../lib/adapter'
import { channelMailkubeHealthCheck } from '../lib/health'

const registryKey = Symbol.for('@open-mercato/communication-channels/adapter-registry')
const host = globalThis as unknown as Record<symbol, unknown>

describe('channel_mailkube DI registration', () => {
  let previous: unknown

  beforeEach(() => {
    previous = host[registryKey]
    delete host[registryKey]
  })

  afterEach(() => {
    if (previous === undefined) delete host[registryKey]
    else host[registryKey] = previous
  })

  it('registers the adapter once, the system email resolver and the DI values', () => {
    const container = createContainer()

    register(container)
    register(container)

    expect(hasChannelAdapter('mailkube')).toBe(true)
    expect(getChannelAdapter('mailkube')).toBe(getMailkubeChannelAdapter())
    expect(getSystemEmailProviderConfigResolver('mailkube')).toBeDefined()
    expect(container.resolve('channelMailkubeAdapter')).toBe(getMailkubeChannelAdapter())
    expect(container.resolve('channelMailkubeHealthCheck')).toBe(channelMailkubeHealthCheck)
  })

  it('validates and registers through process activation, and skips an adapter already there', () => {
    const root = createContainer()
    getProcessDiRegistrar(register)!(root)
    expect(() => runProcessActivations(root)).not.toThrow()
    expect(hasChannelAdapter('mailkube')).toBe(true)

    const again = createContainer()
    getProcessDiRegistrar(register)!(again)
    expect(() => runProcessActivations(again)).not.toThrow()
  })
})
