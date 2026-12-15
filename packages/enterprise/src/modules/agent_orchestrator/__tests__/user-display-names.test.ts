/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { displayNameOf, loadUserDisplayNames, resolveUserDisplayNameAccess } from '../lib/identity/userDisplayNames'

const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportTelemetryError(...args) }),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: jest.fn(() => ({ api_keys: { api_key: 'api_keys:api_key' } })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string, params?: Record<string, string>) =>
      fallback.replace('{name}', params?.name ?? ''),
  })),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const NAMED = '33333333-3333-4333-8333-333333333333'
const EMAIL_ONLY = '44444444-4444-4444-8444-444444444444'
const API_KEY = '55555555-5555-4555-8555-555555555555'
const REVOKED_KEY = '66666666-6666-4666-8666-666666666666'
const FOREIGN = '77777777-7777-4777-8777-777777777777'

const em = {} as EntityManager

async function findMock() {
  const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  return findWithDecryption as jest.Mock
}

describe('loadUserDisplayNames', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('skips the lookup when no uuid is given', async () => {
    const find = await findMock()
    expect(await loadUserDisplayNames(em, { tenantId: TENANT }, ['rule:threshold', null, undefined, ''])).toEqual({})
    expect(find).not.toHaveBeenCalled()
  })

  it('binds the user and API-key lookups to the caller tenant', async () => {
    const find = await findMock()
    find.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'User') {
        return [
          { id: NAMED, name: 'Ada Operator', email: 'ada@example.com' },
          { id: EMAIL_ONLY, name: null, email: 'ops@example.com' },
        ]
      }
      if (entity?.name === 'ApiKey') {
        return [
          { id: API_KEY, name: 'ci', deletedAt: null },
          { id: REVOKED_KEY, name: 'old', deletedAt: new Date('2026-01-01T00:00:00.000Z') },
        ]
      }
      return []
    })

    const names = await loadUserDisplayNames(
      em,
      { tenantId: TENANT, organizationId: ORG },
      [NAMED, EMAIL_ONLY, API_KEY, REVOKED_KEY, FOREIGN, NAMED, 'rule:threshold'],
    )

    expect(names).toEqual({
      [NAMED]: 'Ada Operator',
      [EMAIL_ONLY]: 'ops@example.com',
      [API_KEY]: 'API key: ci',
      [REVOKED_KEY]: 'API key: old (revoked)',
    })
    const userCall = find.mock.calls.find((call) => (call[1] as { name?: string }).name === 'User')!
    expect(userCall[2]).toEqual({
      id: { $in: [NAMED, EMAIL_ONLY, API_KEY, REVOKED_KEY, FOREIGN] },
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
    })
    expect(userCall[4]).toEqual({ tenantId: TENANT, organizationId: ORG })
    const apiKeyCall = find.mock.calls.find((call) => (call[1] as { name?: string }).name === 'ApiKey')!
    expect(apiKeyCall[2]).toEqual({ id: { $in: [API_KEY, REVOKED_KEY, FOREIGN] }, tenantId: TENANT, organizationId: ORG })
    expect(displayNameOf(names, FOREIGN)).toBeNull()
  })

  it('respects includeUsers and includeApiKeys options', async () => {
    const find = await findMock()
    find.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'User') return [{ id: NAMED, name: 'Ada Operator', email: 'ada@example.com' }]
      if (entity?.name === 'ApiKey') return [{ id: API_KEY, name: 'ci', deletedAt: null }]
      return []
    })

    expect(
      await loadUserDisplayNames(em, { tenantId: TENANT, organizationId: ORG }, [NAMED, API_KEY], {
        includeUsers: false,
        includeApiKeys: false,
      }),
    ).toEqual({})
    expect(find).not.toHaveBeenCalled()

    const usersOnly = await loadUserDisplayNames(em, { tenantId: TENANT, organizationId: ORG }, [NAMED, API_KEY], {
      includeUsers: true,
      includeApiKeys: false,
    })
    expect(usersOnly).toEqual({ [NAMED]: 'Ada Operator' })
    expect(find).toHaveBeenCalledTimes(1)

    find.mockClear()
    const keysOnly = await loadUserDisplayNames(em, { tenantId: TENANT, organizationId: ORG }, [NAMED, API_KEY], {
      includeUsers: false,
      includeApiKeys: true,
    })
    expect(keysOnly).toEqual({ [API_KEY]: 'API key: ci' })
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('does not query API keys when every id resolved to a user', async () => {
    const find = await findMock()
    find.mockResolvedValueOnce([{ id: NAMED, name: 'Ada Operator', email: 'ada@example.com' }])

    expect(await loadUserDisplayNames(em, { tenantId: TENANT }, [NAMED])).toEqual({ [NAMED]: 'Ada Operator' })
    expect(find).toHaveBeenCalledTimes(1)
  })
})

describe('resolveUserDisplayNameAccess', () => {
  const auth = { sub: NAMED, tenantId: TENANT, orgId: ORG } as unknown as Parameters<typeof resolveUserDisplayNameAccess>[1]

  beforeEach(() => {
    mockReportTelemetryError.mockReset()
  })

  it('grants per-entity access based on auth.users.list and api_keys.view features', async () => {
    const loadAcl = jest.fn(async () => ({ isSuperAdmin: false, features: ['auth.users.list'] }))
    const container = { resolve: (token: string) => (token === 'rbacService' ? { loadAcl } : null) } as unknown as AwilixContainer

    const access = await resolveUserDisplayNameAccess(container, auth, { tenantId: TENANT, organizationId: ORG })
    expect(access).toEqual({ includeUsers: true, includeApiKeys: false })
    expect(loadAcl).toHaveBeenCalledWith(NAMED, { tenantId: TENANT, organizationId: ORG })
  })

  it('fails closed when rbacService is missing or throws', async () => {
    const missingContainer = { resolve: () => null } as unknown as AwilixContainer
    expect(await resolveUserDisplayNameAccess(missingContainer, auth, { tenantId: TENANT, organizationId: ORG })).toEqual({
      includeUsers: false,
      includeApiKeys: false,
    })

    const throwingContainer = {
      resolve: () => ({ loadAcl: async () => { throw new Error('db down') } }),
    } as unknown as AwilixContainer
    expect(await resolveUserDisplayNameAccess(throwingContainer, auth, { tenantId: TENANT, organizationId: ORG })).toEqual({
      includeUsers: false,
      includeApiKeys: false,
    })

    mockReportTelemetryError.mockReset()
    const resolveErr = new Error('rbacService not registered')
    const resolveThrowingContainer = {
      resolve: () => { throw resolveErr },
    } as unknown as AwilixContainer
    expect(await resolveUserDisplayNameAccess(resolveThrowingContainer, auth, { tenantId: TENANT, organizationId: ORG })).toEqual({
      includeUsers: false,
      includeApiKeys: false,
    })
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      resolveErr,
      expect.objectContaining({
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.user_display_names_rbac_unavailable',
      }),
    )

    mockReportTelemetryError.mockReset()
    const featureErr = new Error('rbac feature check failed')
    const featureThrowingContainer = {
      resolve: () => ({ userHasAllFeatures: async () => { throw featureErr } }),
    } as unknown as AwilixContainer
    expect(await resolveUserDisplayNameAccess(featureThrowingContainer, auth, { tenantId: TENANT, organizationId: ORG })).toEqual({
      includeUsers: false,
      includeApiKeys: false,
    })
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      featureErr,
      expect.objectContaining({
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.user_display_names_feature_check_failed',
        attributes: { feature: 'auth.users.list' },
      }),
    )
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      featureErr,
      expect.objectContaining({
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.user_display_names_feature_check_failed',
        attributes: { feature: 'api_keys.view' },
      }),
    )
  })
})
