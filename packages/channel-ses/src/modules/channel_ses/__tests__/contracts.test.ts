import { features } from '../acl'
import { sesCapabilities } from '../capabilities'
import { integration } from '../integration'
import { metadata } from '../index'
import { getSesChannelAdapter } from '../lib/adapter'

describe('channel_ses contracts', () => {
  it('declares supported module metadata and coordinated versions', () => {
    expect(metadata).toEqual(expect.objectContaining({
      id: 'channel_ses',
      version: '0.1.0',
      requires: ['communication_channels', 'integrations'],
    }))
    expect(integration).toEqual(expect.objectContaining({
      version: '0.1.0',
      healthCheck: { service: 'channelSesHealthCheck' },
    }))
    expect(metadata).not.toHaveProperty('dependencies')
  })

  it('exports catalog-compatible ACL features and honest capabilities', () => {
    expect(features).toEqual([
      { id: 'channel_ses.view', title: expect.any(String), module: 'channel_ses' },
      { id: 'channel_ses.configure', title: expect.any(String), module: 'channel_ses' },
    ])
    expect(sesCapabilities.fileSharing).toBe(false)
  })

  it('declares tenant scope and credential validation so employees cannot connect personal SES channels', () => {
    const adapter = getSesChannelAdapter()
    expect(adapter.channelScope).toBe('tenant')
    expect(typeof adapter.validateCredentials).toBe('function')
  })
})
