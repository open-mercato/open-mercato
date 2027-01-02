import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { LoginToken, Session, User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { getSharedApiKeyAuthCache, resetSharedApiKeyAuthCacheForTests } from '@open-mercato/shared/lib/auth/apiKeyAuthCache'
import {
  isSessionOwnerEligibleByCheckers,
  resetSessionOwnerEligibilityCheckersForTests,
} from '@open-mercato/shared/lib/auth/sessionOwnerEligibility'
import { lockLateAuthorizationApiKeyRows } from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { SsoConfig, SsoIdentity, SsoUserDeactivation } from '../../data/entities'
import type { ScimScope } from '../../api/scim/context'
import { register as registerSsoDi } from '../../di'
import {
  isSsoSessionOwnerEligible,
  registerSsoSessionOwnerEligibilityChecker,
} from '../../lib/sessionOwnerEligibility'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'
import { ScimService } from '../scimService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockAuthorizationUserRows: jest.fn(),
  lockLateAuthorizationApiKeyRows: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => key })),
}))

jest.mock('../../lib/oidc-provider', () => ({
  OidcProvider: class { protocol = 'oidc' },
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CONFIG_ID = '44444444-4444-4444-8444-444444444444'
const IDENTITY_ID = '55555555-5555-4555-8555-555555555555'
const KEY_ID_1 = '66666666-6666-4666-8666-666666666666'
const KEY_ID_2 = '77777777-7777-4777-8777-777777777777'
const BASE_URL = 'https://mercato.example'

function createScimFixture(options: {
  configTenantId?: string | null
  sessionApiKeys?: Array<{ id: string; organizationId: string | null }>
  failAfterDeactivation?: boolean
} = {}) {
  const configTenantId = options.configTenantId === undefined ? TENANT_ID : options.configTenantId
  const config = {
    id: CONFIG_ID,
    organizationId: ORG_ID,
    tenantId: configTenantId,
    isActive: true,
    jitEnabled: false,
    autoLinkByEmail: true,
    allowedDomains: ['example.com'],
    authorizationUserId: '88888888-8888-4888-8888-888888888888',
    deletedAt: null,
  } as SsoConfig
  const user = {
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    name: 'SCIM Admin',
    email: 'scim-admin@example.com',
    isConfirmed: true,
    deletedAt: null,
  } as User
  const identity = {
    id: IDENTITY_ID,
    userId: USER_ID,
    tenantId: configTenantId,
    organizationId: ORG_ID,
    ssoConfigId: CONFIG_ID,
    idpSubject: 'ext-1',
    externalId: 'ext-1',
    idpEmail: user.email,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    deletedAt: null,
  } as SsoIdentity
  const scope: ScimScope = {
    ssoConfigId: CONFIG_ID,
    organizationId: ORG_ID,
    tenantId: configTenantId,
    actorUserId: '99999999-9999-4999-8999-999999999999',
    config,
  }
  const sessionApiKeys = options.sessionApiKeys ?? [
    { id: KEY_ID_1, organizationId: ORG_ID },
    { id: KEY_ID_2, organizationId: null },
  ]
  let deactivation: SsoUserDeactivation | null = null
  const em = {
    transactional: jest.fn(),
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === SsoIdentity) return identity
      if (entity === SsoUserDeactivation) return deactivation
      return null
    }),
    create: jest.fn((entity: unknown, values: Record<string, unknown>) => {
      const record = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ...values }
      if (entity === SsoUserDeactivation) deactivation = record as unknown as SsoUserDeactivation
      return record
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    nativeDelete: jest.fn(async () => 1),
  }
  em.persist.mockReturnValue(em)
  em.transactional.mockImplementation(async (operation: (manager: EntityManager) => Promise<unknown>) => {
    const result = await operation(em as unknown as EntityManager)
    if (options.failAfterDeactivation) {
      throw new Error('[internal] simulated rollback')
    }
    return result
  })
  jest.mocked(findOneWithDecryption).mockImplementation(async (_manager, entity) => {
    if (entity === SsoConfig) return config
    if (entity === User) return user
    if (entity === SsoUserDeactivation) return null
    return null
  })
  jest.mocked(findWithDecryption).mockImplementation(async (_manager, entity) => {
    if (entity === ApiKey) return sessionApiKeys as never
    return []
  })
  const authorization = {
    assertConfiguration: jest.fn().mockResolvedValue(TENANT_ID),
    assertAccount: jest.fn().mockResolvedValue(TENANT_ID),
  }
  const service = new ScimService(em as unknown as EntityManager, authorization as unknown as SsoAuthorizationService)
  return { em, scope, service, user, identity, authorization }
}

describe('SCIM deactivation session API key cleanup', () => {
  let previousModules: Module[] | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    resetSharedApiKeyAuthCacheForTests()
    resetSessionOwnerEligibilityCheckersForTests()
    previousModules = tryGetModules()
    registerModules([
      { id: 'auth', info: {} },
      { id: 'api_keys', info: {} },
      { id: 'sso', info: {} },
    ])
  })

  afterEach(() => {
    resetSharedApiKeyAuthCacheForTests()
    resetSessionOwnerEligibilityCheckersForTests()
    registerModules(previousModules ?? [])
    previousModules = null
  })

  it.each([
    ['PATCH active:false (explicit config tenant)', 'PATCH', TENANT_ID],
    ['PATCH active:false (omitted config tenant)', 'PATCH', null],
    ['DELETE (explicit config tenant)', 'DELETE', TENANT_ID],
    ['DELETE (omitted config tenant)', 'DELETE', null],
  ] as const)('deletes session-bound API keys and invalidates the cache on SCIM %s', async (_label, method, configTenantId) => {
    const { em, scope, service } = createScimFixture({ configTenantId })
    const cache = getSharedApiKeyAuthCache()
    cache.setSuccess('secret-mcp-1', { keyId: KEY_ID_1, sessionBound: true }, null)
    cache.setSuccess('secret-mcp-2', { keyId: KEY_ID_2, sessionBound: true }, null)
    cache.setSuccess('secret-other-user', { keyId: 'other-key', sessionBound: true }, null)

    if (method === 'PATCH') {
      const result = await service.patchUser(
        IDENTITY_ID,
        [{ op: 'replace', path: 'active', value: false }],
        scope,
        BASE_URL,
      )
      expect(result.active).toBe(false)
    } else {
      await service.deleteUser(IDENTITY_ID, scope)
    }

    expect(em.nativeDelete).toHaveBeenCalledWith(Session, { user: USER_ID })
    expect(em.nativeDelete).toHaveBeenCalledWith(LoginToken, { user: USER_ID, usedAt: null })
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      ApiKey,
      { $or: [{ sessionUserId: USER_ID }, { actingUserId: USER_ID }], tenantId: TENANT_ID },
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      { tenantId: TENANT_ID, organizationId: null },
    )
    expect(lockLateAuthorizationApiKeyRows).toHaveBeenCalledWith(em, [KEY_ID_1, KEY_ID_2])
    const lockCallOrder = jest.mocked(lockLateAuthorizationApiKeyRows).mock.invocationCallOrder[0]
    const apiKeyDeleteCallIndex = em.nativeDelete.mock.calls.findIndex(([entity]) => entity === ApiKey)
    expect(apiKeyDeleteCallIndex).toBeGreaterThanOrEqual(0)
    expect(lockCallOrder).toBeLessThan(em.nativeDelete.mock.invocationCallOrder[apiKeyDeleteCallIndex])
    expect(em.nativeDelete).toHaveBeenCalledWith(ApiKey, {
      id: { $in: [KEY_ID_1, KEY_ID_2] },
      tenantId: TENANT_ID,
      $or: [{ sessionUserId: USER_ID }, { actingUserId: USER_ID }],
    })
    expect(cache.get('secret-mcp-1')).toBeUndefined()
    expect(cache.get('secret-mcp-2')).toBeUndefined()
    expect(cache.get('secret-other-user')).toEqual({ keyId: 'other-key', sessionBound: true })
  })

  it('aborts API key deletion with 409 without mutating cache when a late session key is contended', async () => {
    const { em, scope, service } = createScimFixture()
    const cache = getSharedApiKeyAuthCache()
    cache.setSuccess('secret-mcp-1', { keyId: KEY_ID_1, sessionBound: true }, null)
    jest.mocked(lockLateAuthorizationApiKeyRows).mockRejectedValueOnce(new CrudHttpError(409, { error: 'drift' }))

    await expect(service.deleteUser(IDENTITY_ID, scope)).rejects.toMatchObject({ status: 409 })
    expect(em.nativeDelete).not.toHaveBeenCalledWith(ApiKey, expect.anything())
    expect(cache.get('secret-mcp-1')).toEqual({ keyId: KEY_ID_1, sessionBound: true })
  })

  it('deletes session-bound API keys when SCIM POST links an existing user as active:false', async () => {
    const { em, scope, service, user } = createScimFixture()
    em.findOne.mockResolvedValue(null)
    const cache = getSharedApiKeyAuthCache()
    cache.setSuccess('secret-mcp-1', { keyId: KEY_ID_1, sessionBound: true }, null)

    const result = await service.createUser({ userName: user.email, active: false }, scope, BASE_URL)
    expect(result.status).toBe(201)
    expect(em.nativeDelete).toHaveBeenCalledWith(ApiKey, {
      id: { $in: [KEY_ID_1, KEY_ID_2] },
      tenantId: TENANT_ID,
      $or: [{ sessionUserId: USER_ID }, { actingUserId: USER_ID }],
    })
    expect(cache.get('secret-mcp-1')).toBeUndefined()
  })

  it('does not invalidate the API key auth cache if the deactivation transaction rolls back', async () => {
    const { scope, service } = createScimFixture({ failAfterDeactivation: true })
    const cache = getSharedApiKeyAuthCache()
    cache.setSuccess('secret-mcp-1', { keyId: KEY_ID_1, sessionBound: true }, null)

    await expect(service.deleteUser(IDENTITY_ID, scope)).rejects.toThrow('simulated rollback')
    expect(cache.get('secret-mcp-1')).toEqual({ keyId: KEY_ID_1, sessionBound: true })
  })

  it('skips API key deletion cleanly when the optional api_keys module is disabled', async () => {
    registerModules([{ id: 'auth', info: {} }, { id: 'sso', info: {} }])
    const { em, scope, service } = createScimFixture()

    await service.deleteUser(IDENTITY_ID, scope)

    expect(em.nativeDelete).toHaveBeenCalledWith(Session, { user: USER_ID })
    expect(em.nativeDelete).toHaveBeenCalledWith(LoginToken, { user: USER_ID, usedAt: null })
    expect(em.nativeDelete).not.toHaveBeenCalledWith(ApiKey, expect.anything())
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})

describe('SSO session owner eligibility checker', () => {
  let previousModules: Module[] | null = null
  const em = {} as EntityManager
  const scope = { userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

  beforeEach(() => {
    jest.clearAllMocks()
    resetSessionOwnerEligibilityCheckersForTests()
    previousModules = tryGetModules()
    registerModules([
      { id: 'auth', info: {} },
      { id: 'api_keys', info: {} },
      { id: 'sso', info: {} },
    ])
  })

  afterEach(() => {
    resetSessionOwnerEligibilityCheckersForTests()
    registerModules(previousModules ?? [])
    previousModules = null
  })

  it('rejects a user with an active SSO deactivation across any organization scope using refresh: true', async () => {
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: 'deact-1', userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, ssoConfigId: CONFIG_ID, reactivatedAt: null } as SsoUserDeactivation,
    ])

    for (const orgScope of [ORG_ID, null, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']) {
      await expect(isSsoSessionOwnerEligible(em, { ...scope, organizationId: orgScope })).resolves.toBe(false)
    }
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      SsoUserDeactivation,
      { userId: USER_ID, reactivatedAt: null, $or: [{ tenantId: TENANT_ID }, { tenantId: null }] },
      { refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('batches legacy tenantless SSO deactivation checks with $in queries across multiple orgs and configs', async () => {
    const otherTenantOrgId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const otherConfigId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    jest.mocked(findWithDecryption)
      .mockResolvedValueOnce([
        { id: 'legacy-other', userId: USER_ID, tenantId: null, organizationId: otherTenantOrgId, ssoConfigId: otherConfigId, reactivatedAt: null } as SsoUserDeactivation,
        { id: 'legacy-match', userId: USER_ID, tenantId: null, organizationId: ORG_ID, ssoConfigId: CONFIG_ID, reactivatedAt: null } as SsoUserDeactivation,
      ])
      .mockResolvedValueOnce([{ id: ORG_ID } as Organization])
      .mockResolvedValueOnce([{ id: CONFIG_ID, organizationId: ORG_ID } as SsoConfig])

    await expect(isSsoSessionOwnerEligible(em, { ...scope, organizationId: null })).resolves.toBe(false)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(findWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      Organization,
      { id: { $in: [otherTenantOrgId, ORG_ID] }, tenant: TENANT_ID },
      { fields: ['id'], refresh: true },
      { tenantId: TENANT_ID, organizationId: null },
    )
    expect(findWithDecryption).toHaveBeenNthCalledWith(
      3,
      em,
      SsoConfig,
      { id: { $in: [CONFIG_ID] }, organizationId: { $in: [ORG_ID] }, tenantId: null },
      { fields: ['id', 'organizationId'], refresh: true },
      { tenantId: null, organizationId: null },
    )
  })

  it('requires exact (ssoConfigId, organizationId) pair match for batched legacy SSO deactivations', async () => {
    const secondOrgId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const secondConfigId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    jest.mocked(findWithDecryption)
      .mockResolvedValueOnce([
        { id: 'legacy-cross', userId: USER_ID, tenantId: null, organizationId: ORG_ID, ssoConfigId: secondConfigId, reactivatedAt: null } as SsoUserDeactivation,
      ])
      .mockResolvedValueOnce([{ id: ORG_ID } as Organization])
      .mockResolvedValueOnce([{ id: secondConfigId, organizationId: secondOrgId } as SsoConfig])

    await expect(isSsoSessionOwnerEligible(em, scope)).resolves.toBe(true)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('allows an active user in a single indexed lookup without touching Organization or SsoConfig', async () => {
    jest.mocked(findWithDecryption).mockResolvedValue([])

    await expect(isSsoSessionOwnerEligible(em, scope)).resolves.toBe(true)
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('skips SSO lookups when the sso module is disabled in the module registry', async () => {
    registerModules([{ id: 'auth', info: {} }, { id: 'api_keys', info: {} }])

    await expect(isSsoSessionOwnerEligible(em, scope)).resolves.toBe(true)
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('still runs SSO lookups when sso is enabled in the module registry even if metadata.find misses a duplicate class ref', async () => {
    const duplicateBundleEm = {
      getMetadata: () => ({ find: () => undefined }),
    } as unknown as EntityManager
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: 'deact-1', userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, ssoConfigId: CONFIG_ID, reactivatedAt: null } as SsoUserDeactivation,
    ])

    await expect(isSsoSessionOwnerEligible(duplicateBundleEm, scope)).resolves.toBe(false)
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('registers the sso checker through sso DI registration and hooks into the shared eligibility check', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ em: asValue(em), rbacService: asValue({}) })
    registerSsoDi(container)
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: 'deact-1', userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, ssoConfigId: CONFIG_ID, reactivatedAt: null } as SsoUserDeactivation,
    ])

    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(false)

    const dispose = registerSsoSessionOwnerEligibilityChecker()
    dispose()
    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(true)
  })
})
