const reportError = jest.fn()

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => null),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

import type { AwilixContainer } from 'awilix'
import { loadInboundSourcesUserFeatures } from '../inbound-sources-route'

function containerWith(rbacService: Record<string, unknown>): AwilixContainer {
  return { resolve: (name: string) => (name === 'rbacService' ? rbacService : null) } as unknown as AwilixContainer
}

afterEach(() => jest.clearAllMocks())

describe('loadInboundSourcesUserFeatures', () => {
  it('prefers getGrantedFeatures when available on rbacService', async () => {
    const getGrantedFeatures = jest.fn(async () => ['communication_channels.channel.inbound_sources.manage'])
    const loadAcl = jest.fn()
    await expect(
      loadInboundSourcesUserFeatures(containerWith({ getGrantedFeatures, loadAcl }), 'u', 't', 'o'),
    ).resolves.toEqual(['communication_channels.channel.inbound_sources.manage'])
    expect(getGrantedFeatures).toHaveBeenCalledWith('u', { tenantId: 't', organizationId: 'o' })
    expect(loadAcl).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('returns the wildcard for a super-admin and enforces organization scope on loadAcl fallback', async () => {
    await expect(
      loadInboundSourcesUserFeatures(
        containerWith({ loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: [], organizations: null })) }),
        'u',
        't',
        'o',
      ),
    ).resolves.toEqual(['*'])
    await expect(
      loadInboundSourcesUserFeatures(
        containerWith({ loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['communication_channels.manage'], organizations: null })) }),
        'u',
        't',
        'o',
      ),
    ).resolves.toEqual(['communication_channels.manage'])
    await expect(
      loadInboundSourcesUserFeatures(
        containerWith({ loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['communication_channels.manage'], organizations: ['other-org'] })) }),
        'u',
        't',
        'o',
      ),
    ).resolves.toEqual([])
    await expect(
      loadInboundSourcesUserFeatures(
        containerWith({ loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['communication_channels.manage'], organizations: [] })) }),
        'u',
        't',
        null,
      ),
    ).resolves.toEqual([])
    await expect(
      loadInboundSourcesUserFeatures(
        containerWith({ loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['communication_channels.manage'], organizations: ['__all__'] })) }),
        'u',
        't',
        'o',
      ),
    ).resolves.toEqual(['communication_channels.manage'])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('fails closed and reports the error when the ACL cannot be loaded', async () => {
    const failure = new Error('cache unavailable')
    await expect(
      loadInboundSourcesUserFeatures(containerWith({ getGrantedFeatures: jest.fn(async () => { throw failure }) }), 'u', 't', 'o'),
    ).resolves.toEqual([])
    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'communication_channels',
      code: 'communication_channels.inbound_sources_acl_load_failed',
    }))
  })
})
