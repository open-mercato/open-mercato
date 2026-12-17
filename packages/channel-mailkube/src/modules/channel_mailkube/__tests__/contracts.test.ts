import { features } from '../acl'
import { mailkubeCapabilities } from '../capabilities'
import { integration } from '../integration'
import { metadata } from '../index'
import { privacy } from '../privacy'
import { getMailkubeChannelAdapter } from '../lib/adapter'

describe('channel_mailkube contracts', () => {
  it('declares module metadata with integrations as an optional dependency', () => {
    expect(metadata).toEqual(expect.objectContaining({
      id: 'channel_mailkube',
      version: '0.1.0',
      requires: ['communication_channels'],
      optionalRequires: ['integrations'],
    }))
    expect(metadata).not.toHaveProperty('dependencies')
    expect(integration).toEqual(expect.objectContaining({
      providerKey: 'mailkube',
      version: '0.1.0',
      healthCheck: { service: 'channelMailkubeHealthCheck' },
    }))
  })

  it('exports catalog-compatible ACL features and honest capabilities', () => {
    expect(features).toEqual([
      { id: 'channel_mailkube.view', title: expect.any(String), module: 'channel_mailkube' },
      { id: 'channel_mailkube.configure', title: expect.any(String), module: 'channel_mailkube' },
    ])
    expect(mailkubeCapabilities.fileSharing).toBe(false)
    expect(mailkubeCapabilities.conversationHistory).toBe(false)
  })

  it('owns no tables', () => {
    expect(privacy.dataClasses).toEqual([])
  })

  it('connects tenant-wide, because system email only resolves channels with userId null', () => {
    expect(getMailkubeChannelAdapter().channelScope).toBe('tenant')
  })

  it('declares every credential field the schema requires', () => {
    const declared = integration.credentials?.fields.map((field) => field.key) ?? []
    expect(declared).toEqual(['apiKey', 'fromAddress'])
  })
})
