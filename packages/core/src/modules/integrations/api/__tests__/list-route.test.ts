/** @jest-environment node */

import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { clearRegisteredIntegrations, registerBundle, registerIntegration } from '@open-mercato/shared/modules/integrations/types'
import { IntegrationCredentials, IntegrationState } from '../../data/entities'
import { createCredentialsService } from '../../lib/credentials-service'
import { createIntegrationStateService } from '../../lib/state-service'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ tenantId: 'tenant', orgId: 'home' }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async () => 'selected',
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../umes-read', () => ({
  integrationApiRoutePaths: { list: 'integrations' },
  runIntegrationsReadBeforeInterceptors: async () => ({ ok: true }),
  finalizeIntegrationsReadResponse: ({ body }: { body: unknown }) => Response.json(body),
}))

const scope = { tenantId: 'tenant', organizationId: 'selected' }
const read = jest.mocked(findWithDecryption)

describe('integration marketplace query scope', () => {
  beforeEach(() => {
    read.mockReset()
    const services: Record<string, unknown> = {
      integrationCredentialsService: createCredentialsService({} as never),
      integrationStateService: createIntegrationStateService({} as never),
      integrationLogService: { aggregateAnalytics: async () => new Map() },
    }
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (key: string) => services[key],
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  })

  afterEach(clearRegisteredIntegrations)

  it.each([1, 25, 100])('only reads the selected search result from %i providers', async (size) => {
    for (let index = 0; index < size; index += 1) {
      registerIntegration({ id: String(index), title: index === 0 ? 'Matching' : 'Other' })
    }
    read.mockResolvedValue([])
    const response = await GET(new Request('http://localhost/api/integrations?q=matching'))
    expect(await response.json()).toMatchObject({ total: 1, items: [{ id: '0' }] })
    expect(read).toHaveBeenCalledTimes(2)
    for (const entity of [IntegrationState, IntegrationCredentials]) {
      expect(read).toHaveBeenCalledWith(expect.anything(), entity, expect.objectContaining({
        ...scope, integrationId: { $in: ['0'] }, deletedAt: null,
      }), entity === IntegrationState ? undefined : expect.anything(), scope)
    }
  })

  it('paginates before loading credentials but counts every filtered bundle member', async () => {
    registerBundle({ id: 'bundle', title: 'Group', description: 'Group' })
    for (const id of ['beta', 'alpha', 'gamma']) registerIntegration({ id, title: id, bundleId: 'bundle' })
    read.mockResolvedValueOnce([{ integrationId: 'beta', isEnabled: true }])
      .mockResolvedValueOnce([{ integrationId: 'bundle', credentials: { configured: true } }])
    const response = await GET(new Request('http://localhost/api/integrations?page=2&pageSize=1'))
    expect(await response.json()).toMatchObject({
      total: 3, items: [{ id: 'beta', hasCredentials: true }],
      bundles: [{ id: 'bundle', integrationCount: 3, enabledCount: 1 }],
    })
    expect(read.mock.calls[1][2]).toMatchObject({ integrationId: { $in: ['beta', 'bundle'] }, userId: null, credentialKey: null })
  })

  it('uses the entire enabled set when filtering by health', async () => {
    for (const id of ['alpha', 'beta', 'gamma']) {
      registerIntegration({ id, title: id, healthCheck: { service: 'probe' } })
    }
    read.mockResolvedValueOnce([
      { integrationId: 'alpha', isEnabled: true, lastHealthStatus: 'unhealthy' },
      { integrationId: 'beta', isEnabled: true, lastHealthStatus: 'healthy' },
    ]).mockResolvedValueOnce([
      { integrationId: 'alpha', credentials: { configured: true } },
      { integrationId: 'beta', credentials: { configured: true } },
    ])
    const response = await GET(new Request('http://localhost/api/integrations?pageSize=1&isEnabled=true&healthStatus=healthy'))
    expect(await response.json()).toMatchObject({ total: 1, items: [{ id: 'beta', healthStatus: 'healthy' }] })
    expect(read.mock.calls[1][2]).toMatchObject({ integrationId: { $in: ['alpha', 'beta'] } })
  })
})
