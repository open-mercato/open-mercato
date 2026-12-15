import { getSystemEmailProviderConfigResolver } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'

const mockApplyPreset = jest.fn()
const mockRegisterChannelAdapter = jest.fn()
const mockRegistered = new Set<string>()

jest.mock('../lib/preset', () => ({
  ...jest.requireActual('../lib/preset'),
  applyMailkubeEnvPreset: (...args: unknown[]) => mockApplyPreset(...args),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton', () => ({
  hasChannelAdapter: (key: string) => mockRegistered.has(key),
  registerChannelAdapter: (adapter: { providerKey: string }) => {
    mockRegisterChannelAdapter(adapter)
    mockRegistered.add(adapter.providerKey)
  },
}))

describe('channel_mailkube setup', () => {
  it('registers the adapter once and the system email resolver on import', async () => {
    const { setup } = await import('../setup')

    expect(mockRegisterChannelAdapter).toHaveBeenCalledTimes(1)
    expect(mockRegisterChannelAdapter).toHaveBeenCalledWith(expect.objectContaining({ providerKey: 'mailkube' }))
    expect(getSystemEmailProviderConfigResolver('mailkube')).toBeDefined()

    const ctx = { em: {}, container: {}, tenantId: 'tenant-1', organizationId: 'org-1' }
    await setup.seedDefaults?.(ctx as never)
    expect(mockRegisterChannelAdapter).toHaveBeenCalledTimes(1)
    expect(mockApplyPreset).toHaveBeenCalledWith(ctx)
  })

  it('grants both features to superadmin and admin', async () => {
    const { setup } = await import('../setup')
    const granted = ['channel_mailkube.view', 'channel_mailkube.configure']

    expect(setup.defaultRoleFeatures).toEqual({ superadmin: granted, admin: granted })
  })
})
