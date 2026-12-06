const reportError = jest.fn()

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => null),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

import type { AwilixContainer } from 'awilix'
import { loadInboundSourcesUserFeatures } from '../inbound-sources-route'

function containerWith(loadAcl: jest.Mock): AwilixContainer {
  return { resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null) } as unknown as AwilixContainer
}

afterEach(() => jest.clearAllMocks())

describe('loadInboundSourcesUserFeatures', () => {
  it('returns the wildcard for a super-admin and the granted features otherwise', async () => {
    await expect(
      loadInboundSourcesUserFeatures(containerWith(jest.fn(async () => ({ isSuperAdmin: true, features: [], organizations: null }))), 'u', 't', 'o'),
    ).resolves.toEqual(['*'])
    await expect(
      loadInboundSourcesUserFeatures(
        containerWith(jest.fn(async () => ({ isSuperAdmin: false, features: ['communication_channels.manage'], organizations: null }))),
        'u',
        't',
        'o',
      ),
    ).resolves.toEqual(['communication_channels.manage'])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('fails closed and reports the error when the ACL cannot be loaded', async () => {
    const failure = new Error('cache unavailable')
    await expect(loadInboundSourcesUserFeatures(containerWith(jest.fn(async () => { throw failure })), 'u', 't', 'o')).resolves.toEqual([])
    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'communication_channels',
      code: 'communication_channels.inbound_sources_acl_load_failed',
    }))
  })
})
