const verifyJwt = jest.fn(() => {
  throw new Error('no jwt')
})
const createRequestContainer = jest.fn()
const findApiKeyBySecret = jest.fn()
const emFind = jest.fn()
const emFindOne = jest.fn()
const emPersist = jest.fn()
const emFlush = jest.fn()
const emNativeUpdate = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
}))

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({
  verifyJwt: (...args: unknown[]) => verifyJwt(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/sessionIntegrity', () => ({
  resolveCanonicalStaffAuthContext: jest.fn(async (_em: unknown, auth: unknown) => auth),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => findApiKeyBySecret(...args),
}))

jest.mock('@open-mercato/core/modules/api_keys/data/entities', () => ({
  ApiKey: class {},
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  Role: class {},
  RoleAcl: class {},
  User: class {},
  UserRole: class {},
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
  findOneWithDecryption: (_manager: unknown, ...args: unknown[]) => emFindOne(...args),
}))

jest.mock('@open-mercato/core/modules/directory/data/entities', () => ({
  Organization: class {},
  Tenant: class {},
}))

const em = {
  find: (...args: unknown[]) => emFind(...args),
  findOne: (...args: unknown[]) => emFindOne(...args),
  persist: (...args: unknown[]) => {
    emPersist(...args)
    return { flush: (...flushArgs: unknown[]) => emFlush(...flushArgs) }
  },
  flush: (...args: unknown[]) => emFlush(...args),
  nativeUpdate: (...args: unknown[]) => emNativeUpdate(...args),
}

describe('resolveApiKeyAuth caching + lastUsedAt debounce', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? em : null),
    })
    emFind.mockResolvedValue([])
    emFindOne.mockResolvedValue(null)
    findWithDecryption.mockResolvedValue([])
    emPersist.mockReturnValue(undefined)
    emFlush.mockResolvedValue(undefined)
    emNativeUpdate.mockResolvedValue(1)
    const { resetSharedApiKeyAuthCacheForTests } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
    resetSharedApiKeyAuthCacheForTests()
  })

  function buildRequest(secret: string): Request {
    return new Request('https://example.test/api/test', {
      headers: { 'x-api-key': secret },
    })
  }

  it.each(['succeeds', 'fails'])('serves repeated requests from cache when the last-used write %s', async (outcome) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    emFindOne.mockResolvedValue({ expiresAt: null })
    if (outcome === 'fails') emNativeUpdate.mockRejectedValueOnce(new Error('timestamp write failed'))
    const record = {
      id: 'key-cache-1',
      name: 'cached',
      tenantId: null,
      organizationId: null,
      rolesJson: [],
      sessionUserId: null,
      createdBy: null,
      expiresAt: null,
      lastUsedAt: null,
    }
    findApiKeyBySecret.mockResolvedValue(record)

    const first = await getAuthFromRequest(buildRequest('cache-secret-1'))
    const second = await getAuthFromRequest(buildRequest('cache-secret-1'))
    const third = await getAuthFromRequest(buildRequest('cache-secret-1'))

    expect(first).toMatchObject({ isApiKey: true, keyId: 'key-cache-1' })
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(emNativeUpdate).toHaveBeenCalledTimes(1)
    expect(emNativeUpdate).toHaveBeenCalledWith(
      ApiKey,
      { id: record.id, tenantId: null, organizationId: null, deletedAt: null },
      { lastUsedAt: expect.any(Date) },
    )
    expect(record.lastUsedAt).toBeNull()
    expect(emPersist).not.toHaveBeenCalled()
    expect(emFlush).not.toHaveBeenCalled()
  })

  it.each([
    ['global key deletion', null, null, { deletedAt: new Date() }],
    ['scoped key deletion', 'tenant-1', 'org-1', { deletedAt: new Date() }],
    ['expiration', 'tenant-1', 'org-1', { expiresAt: new Date(0) }],
    ['tenant change', 'tenant-1', 'org-1', { tenantId: 'tenant-2' }],
    ['organization change', 'tenant-1', 'org-1', { organizationId: 'org-2' }],
  ] as const)('rejects a cached regular key after %s in independent caches', async (_change, tenantId, organizationId, update) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    const { Organization, Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
    const cacheModule = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
    const caches = [cacheModule.createApiKeyAuthCache(), cacheModule.createApiKeyAuthCache()]
    const cacheSpy = jest.spyOn(cacheModule, 'getSharedApiKeyAuthCache')
    const secret = 'synthetic-cached-key'
    const record = {
      id: 'key-liveness', name: 'cached', tenantId, organizationId, rolesJson: [],
      expiresAt: null as Date | null, deletedAt: null as Date | null,
    }
    findApiKeyBySecret.mockResolvedValue(record)
    emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Tenant) return { id: tenantId }
      if (entity === Organization) return { id: organizationId, tenant: { id: tenantId } }
      if (entity !== ApiKey) return null
      return Object.entries(where).every(([field, value]) => record[field as keyof typeof record] === value)
        ? { expiresAt: record.expiresAt }
        : null
    })

    try {
      for (const cache of caches) {
        cacheSpy.mockReturnValue(cache)
        await expect(getAuthFromRequest(buildRequest(secret))).resolves.toMatchObject({ keyId: record.id })
        expect(cache.get(secret)).toMatchObject({ keyId: record.id })
      }

      Object.assign(record, update)

      for (const cache of caches) {
        cacheSpy.mockReturnValue(cache)
        await expect(getAuthFromRequest(buildRequest(secret))).resolves.toBeNull()
        expect(cache.get(secret)).toBeNull()
      }
      expect(emFindOne).toHaveBeenCalledWith(
        ApiKey,
        { id: record.id, tenantId, organizationId, deletedAt: null },
        { fields: ['expiresAt'], disableIdentityMap: true },
        { tenantId, organizationId },
      )
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(2)
    } finally {
      cacheSpy.mockRestore()
    }
  })

  it('keeps a cached regular key retryable when its live read has a transient database failure', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({ id: 'key-unavailable', name: 'cached', rolesJson: [], expiresAt: null })
    const request = buildRequest('synthetic-retry-key')
    await expect(resolveAuthFromRequestDetailed(request)).resolves.toMatchObject({ status: 'authenticated' })

    emFindOne.mockRejectedValueOnce(Object.assign(new Error('connection unavailable'), { code: '53300' }))
    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'error' })

    emFindOne.mockResolvedValue({ expiresAt: null })
    await expect(resolveAuthFromRequestDetailed(request)).resolves.toMatchObject({ status: 'authenticated' })
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
  })

  it('immediately removes revoked session roles and super-admin status while retaining issued roles still held', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getSharedApiKeyAuthCache } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
    const { Role, RoleAcl, User } = await import('@open-mercato/core/modules/auth/data/entities')
    const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    const secret = 'session-role-revocation-secret'
    let currentRoleIds = ['role-super', 'role-reader']
    const record = {
      id: 'key-session-revocation',
      name: 'session role revocation',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: ['role-super', 'role-reader'],
      sessionTokenHash: 'sess_role_revocation',
      sessionUserId: 'session-user-1',
      createdBy: 'session-user-1',
      expiresAt: new Date(Date.now() + 120 * 60_000),
    }
    findApiKeyBySecret.mockResolvedValue(record)
    findWithDecryption.mockImplementation(async () => currentRoleIds.map((roleId) => ({ role: { id: roleId } })))
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === ApiKey) return record
      if (entity === User) return {
        id: 'session-user-1',
        tenantId: 'tenant-1',
        organizationId: null,
      }
      if (entity === Tenant) return { id: 'tenant-1', isActive: true, deletedAt: null }
      return null
    })
    emFind.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Role) {
        const roleIds = (where.id as { $in: string[] }).$in
        return roleIds.map((roleId) => ({
          id: roleId,
          name: roleId === 'role-super' ? 'superadmin' : roleId === 'role-reader' ? 'employee' : 'new-role',
        }))
      }
      const relation = where.role as { $in?: string[]; id?: { $in: string[] } } | undefined
      if (entity === RoleAcl && (relation?.$in ?? relation?.id?.$in ?? []).includes('role-super')) {
        return [{ isSuperAdmin: true, organizationsJson: null }]
      }
      return []
    })

    await expect(getAuthFromRequest(buildRequest(secret))).resolves.toMatchObject({
      roles: ['superadmin', 'employee'],
      isSuperAdmin: false,
    })
    await expect(getAuthFromRequest(buildRequest(secret))).resolves.toMatchObject({ isSuperAdmin: false })

    currentRoleIds = ['role-reader', 'role-new']

    for (const requestNumber of [1, 2]) {
      await expect(getAuthFromRequest(buildRequest(secret))).resolves.toMatchObject({
        roles: ['employee'],
        isSuperAdmin: false,
        userId: 'session-user-1',
      })
      expect(getSharedApiKeyAuthCache().get(secret)).toEqual({ keyId: record.id, sessionBound: true })
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
      expect(emFindOne.mock.calls.filter(([entity]) => entity === ApiKey)).toHaveLength(1 + requestNumber)
    }
    expect(findWithDecryption).toHaveBeenCalledTimes(4)
    expect(emNativeUpdate).toHaveBeenCalledTimes(1)
    expect(emNativeUpdate).toHaveBeenCalledWith(
      ApiKey,
      { id: record.id, tenantId: record.tenantId, organizationId: record.organizationId, deletedAt: null },
      { lastUsedAt: expect.any(Date) },
    )
  })

  it.each(['deleted key', 'expired key', 'deleted owner', 'changed tenant', 'changed organization'])(
    'rejects a cached session identity after %s',
    async (change) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
      const { User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const record = {
        id: 'key-live-session', name: 'session', tenantId: 'tenant-1', organizationId: null,
        rolesJson: [], sessionUserId: 'owner-1', expiresAt: new Date(Date.now() + 60_000),
      }
      const owner = { id: 'owner-1', tenantId: 'tenant-1', organizationId: null as string | null }
      let keyDeleted = false
      let ownerDeleted = false
      findApiKeyBySecret.mockResolvedValue(record)
      emFindOne.mockImplementation(async (entity: unknown) => {
        if (entity === ApiKey) return keyDeleted ? null : record
        if (entity === User) return ownerDeleted ? null : owner
        if (entity === Tenant) return { id: 'tenant-1', isActive: true, deletedAt: null }
        return null
      })
      await expect(getAuthFromRequest(buildRequest('live-session-secret'))).resolves.toMatchObject({ keyId: record.id })

      if (change === 'deleted key') keyDeleted = true
      if (change === 'expired key') record.expiresAt = new Date(Date.now() - 1)
      if (change === 'deleted owner') ownerDeleted = true
      if (change === 'changed tenant') owner.tenantId = 'tenant-other'
      if (change === 'changed organization') owner.organizationId = 'org-other'

      await expect(getAuthFromRequest(buildRequest('live-session-secret'))).resolves.toBeNull()
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
      expect(emFindOne).toHaveBeenCalledWith(ApiKey, { id: record.id, deletedAt: null })
    },
  )

  it('does not extend verified session-secret caching on a cache hit', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    const { User } = await import('@open-mercato/core/modules/auth/data/entities')
    const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
    const now = jest.spyOn(Date, 'now')
    const startedAt = Date.now()
    const record = {
      id: 'key-session-ttl', name: 'session', tenantId: 'tenant-1', organizationId: null,
      rolesJson: [], sessionUserId: 'owner-1', expiresAt: new Date(startedAt + 120_000),
    }
    findApiKeyBySecret.mockResolvedValue(record)
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === ApiKey) return record
      if (entity === User) return { id: 'owner-1', tenantId: 'tenant-1', organizationId: null }
      if (entity === Tenant) return { id: 'tenant-1', isActive: true, deletedAt: null }
      return null
    })
    try {
      now.mockReturnValue(startedAt)
      await getAuthFromRequest(buildRequest('session-ttl-secret'))
      now.mockReturnValue(startedAt + 20_000)
      await getAuthFromRequest(buildRequest('session-ttl-secret'))
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
      now.mockReturnValue(startedAt + 30_001)
      await getAuthFromRequest(buildRequest('session-ttl-secret'))
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })

  it('retains the creator identity for a regular tenant-scoped key', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-tenant-scoped',
      name: 'tenant scoped',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: [],
      sessionTokenHash: null,
      sessionUserId: null,
      sessionSecretEncrypted: null,
      createdBy: 'creator-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      if (where.id === 'creator-1') {
        return { id: 'creator-1', tenantId: 'tenant-1', organizationId: 'creator-org' }
      }
      return null
    })

    const auth = await getAuthFromRequest(buildRequest('tenant-scoped-secret'))

    expect(auth).toMatchObject({
      sub: 'api_key:key-tenant-scoped',
      tenantId: 'tenant-1',
      orgId: null,
      isApiKey: true,
      keyId: 'key-tenant-scoped',
      userId: 'creator-1',
    })
    // The creator remains the key's legacy identity, but its concrete
    // organization does not narrow a tenant-scoped key.
    expect(emFindOne).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'creator-1', deletedAt: null },
      { refresh: true },
    )
  })

  it('rejects a tenant-scoped regular key once its creator is soft-deleted', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-deleted-creator',
      name: 'deleted creator',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: [],
      sessionTokenHash: null,
      sessionUserId: null,
      sessionSecretEncrypted: null,
      createdBy: 'creator-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('deleted-creator-secret')),
    ).resolves.toBeNull()
  })

  it('rejects a tenant-scoped regular key whose creator moved to another tenant', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-foreign-creator',
      name: 'foreign creator',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: [],
      sessionTokenHash: null,
      sessionUserId: null,
      sessionSecretEncrypted: null,
      createdBy: 'creator-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      if (where.id === 'creator-1') {
        return { id: 'creator-1', tenantId: 'tenant-2', organizationId: null }
      }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('foreign-creator-secret')),
    ).resolves.toBeNull()
  })

  it('never caches a role-only super-admin flag for a user-bound key', async () => {
    const { Role, RoleAcl, User } = await import('@open-mercato/core/modules/auth/data/entities')
    const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const record = {
      id: 'bound-super-key', name: 'bound', tenantId: 'tenant-1', organizationId: null,
      rolesJson: ['role-super'], sessionUserId: 'owner-1', createdBy: 'owner-1',
      expiresAt: null, lastUsedAt: null,
    }
    findApiKeyBySecret.mockResolvedValue(record)
    findWithDecryption.mockResolvedValue([{ role: { id: 'role-super' } }])
    emFind.mockImplementation(async (entity: unknown) => {
      if (entity === Role) return [{ id: 'role-super', name: 'superadmin' }]
      if (entity === RoleAcl) return [{ isSuperAdmin: true, organizationsJson: null }]
      return []
    })
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === ApiKey) return record
      if (entity === Tenant) return { id: 'tenant-1' }
      if (entity === User) return { id: 'owner-1', tenantId: 'tenant-1', organizationId: null }
      return null
    })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(getAuthFromRequest(buildRequest('bound-super-secret')))
        .resolves.toMatchObject({ isSuperAdmin: false, userId: 'owner-1', roles: ['superadmin'] })
    }
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    expect(emFindOne.mock.calls.filter((call) => call[0] === Tenant)).toHaveLength(2)
  })

  it('accepts a tenant-scoped regular key that records no creator', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-no-creator',
      name: 'no creator',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: [],
      sessionTokenHash: null,
      sessionUserId: null,
      sessionSecretEncrypted: null,
      createdBy: null,
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('no-creator-secret')),
    ).resolves.toMatchObject({ keyId: 'key-no-creator', tenantId: 'tenant-1' })
  })

  it('retains the creator identity for an organization-scoped regular key', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-organization-scoped',
      name: 'organization scoped',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      rolesJson: [],
      sessionTokenHash: null,
      sessionUserId: null,
      sessionSecretEncrypted: null,
      createdBy: 'creator-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      if (where.id === 'creator-1') {
        return { id: 'creator-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('organization-scoped-secret')),
    ).resolves.toMatchObject({
      sub: 'api_key:key-organization-scoped',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      userId: 'creator-1',
    })
  })

  it('rejects an organization-scoped regular key when its creator scope no longer matches', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-organization-mismatch',
      name: 'organization mismatch',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      rolesJson: [],
      sessionTokenHash: null,
      sessionUserId: null,
      sessionSecretEncrypted: null,
      createdBy: 'creator-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      if (where.id === 'creator-1') {
        return { id: 'creator-1', tenantId: 'tenant-1', organizationId: 'org-2' }
      }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('organization-scope-mismatch-secret')),
    ).resolves.toBeNull()
  })

  it('keeps session keys strictly bound to their persisted user and scope', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-session-scoped',
      name: 'session scoped',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: [],
      sessionTokenHash: 'sess_123',
      sessionUserId: 'session-user-1',
      sessionSecretEncrypted: null,
      createdBy: 'session-user-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      if (where.id === 'session-user-1') {
        return { id: 'session-user-1', tenantId: 'tenant-1', organizationId: 'user-org', isConfirmed: true }
      }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('session-scope-mismatch-secret')),
    ).resolves.toBeNull()
  })

  it.each([null, '', ' '])('fails closed when a row has session markers and owner %p', async (sessionUserId) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-malformed-session',
      name: 'malformed session',
      tenantId: 'tenant-1',
      organizationId: null,
      rolesJson: [],
      sessionTokenHash: 'sess_missing_user',
      sessionUserId,
      sessionSecretEncrypted: null,
      createdBy: 'creator-1',
      expiresAt: null,
      lastUsedAt: null,
    })
    emFindOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === 'tenant-1' && where.isActive === true) return { id: 'tenant-1' }
      return null
    })

    await expect(
      getAuthFromRequest(buildRequest('malformed-session-secret')),
    ).resolves.toBeNull()
    expect(emFindOne).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'creator-1' }),
    )
  })

  describe.each(['sessionTokenHash', 'sessionToken', 'sessionUserId', 'sessionSecretEncrypted'] as const)(
    '%s session-owner liveness',
    (marker) => {
      let keyRecord: Record<string, unknown>
      let owner: { id: string; tenantId: string | null; organizationId: string | null; isConfirmed: boolean; deletedAt: Date | null } | null

      beforeEach(async () => {
        const { User } = await import('@open-mercato/core/modules/auth/data/entities')
        const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
        const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
        owner = { id: 'session-owner', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null }
        keyRecord = {
          id: 'key-owner-liveness',
          name: 'owner liveness',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          rolesJson: [],
          sessionUserId: 'session-owner',
          [marker]: marker === 'sessionUserId' ? 'session-owner' : 'session-marker',
          createdBy: 'session-owner',
          expiresAt: new Date(Date.now() + 30 * 60_000),
        }
        findApiKeyBySecret.mockResolvedValue(keyRecord)
        emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
          if (entity === ApiKey && where.id === keyRecord.id) return keyRecord
          if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
          if (entity !== User || !owner) return null
          return Object.entries(where).every(([field, value]) => owner?.[field as keyof typeof owner] === value)
            ? { ...owner }
            : null
        })
      })

      it('denies an already deactivated owner on a cold lookup', async () => {
        const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
        owner!.isConfirmed = false

        await expect(getAuthFromRequest(buildRequest('owner-liveness-secret'))).resolves.toBeNull()
      })

      it('denies deactivation immediately in two independently prewarmed process caches', async () => {
        const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
        const { createApiKeyAuthCache } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
        const cacheModule = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
        const caches = [createApiKeyAuthCache(), createApiKeyAuthCache()]
        const cacheSpy = jest.spyOn(cacheModule, 'getSharedApiKeyAuthCache')
        try {
          for (const cache of caches) {
            cacheSpy.mockReturnValue(cache)
            await expect(getAuthFromRequest(buildRequest('owner-liveness-secret'))).resolves.toMatchObject({
              keyId: 'key-owner-liveness', userId: 'session-owner',
            })
            expect(cache.get('owner-liveness-secret')).toBeTruthy()
          }
          owner!.isConfirmed = false

          for (const cache of caches) {
            cacheSpy.mockReturnValue(cache)
            await expect(getAuthFromRequest(buildRequest('owner-liveness-secret'))).resolves.toBeNull()
          }
          expect(findApiKeyBySecret).toHaveBeenCalledTimes(2)
        } finally {
          cacheSpy.mockRestore()
        }
      })

      it.each(['inactive', 'deleted', 'missing', 'foreign-tenant', 'foreign-organization'] as const)(
        'denies a prewarmed owner that becomes %s without a local invalidation event',
        async (state) => {
          const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
          await expect(getAuthFromRequest(buildRequest('owner-liveness-secret'))).resolves.toBeTruthy()
          if (state === 'inactive') owner!.isConfirmed = false
          if (state === 'deleted') owner!.deletedAt = new Date()
          if (state === 'missing') owner = null
          if (state === 'foreign-tenant') owner!.tenantId = 'other-tenant'
          if (state === 'foreign-organization') owner!.organizationId = 'other-org'

          await expect(getAuthFromRequest(buildRequest('owner-liveness-secret'))).resolves.toBeNull()
          expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
        },
      )

      it('rechecks an active owner while keeping the expensive secret lookup cached', async () => {
        const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
        const { User } = await import('@open-mercato/core/modules/auth/data/entities')
        const first = await getAuthFromRequest(buildRequest('owner-liveness-secret'))

        await expect(getAuthFromRequest(buildRequest('owner-liveness-secret'))).resolves.toEqual(first)
        expect(first).toMatchObject({ keyId: 'key-owner-liveness', userId: 'session-owner' })
        expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
        expect(emFindOne.mock.calls.filter((call) => call[0] === User)).toHaveLength(2)
        expect(emFindOne).toHaveBeenLastCalledWith(User, expect.objectContaining({
          id: 'session-owner', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null,
        }), { refresh: true })
      })

      it('checks cached tenantless session owners too', async () => {
        const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
        keyRecord = {
          id: 'key-owner-liveness', tenantId: null, organizationId: null, rolesJson: [],
          sessionUserId: 'session-owner', [marker]: marker === 'sessionUserId' ? 'session-owner' : 'session-marker',
          createdBy: 'session-owner', expiresAt: null,
        }
        findApiKeyBySecret.mockResolvedValue(keyRecord)
        owner!.tenantId = null
        owner!.organizationId = null
        await expect(getAuthFromRequest(buildRequest('tenantless-owner-secret'))).resolves.toMatchObject({ tenantId: null })
        owner!.isConfirmed = false

        await expect(getAuthFromRequest(buildRequest('tenantless-owner-secret'))).resolves.toBeNull()
        expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
      })

      it('keeps a cached success retryable when the live owner read has a transient database failure', async () => {
        const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
        const { User } = await import('@open-mercato/core/modules/auth/data/entities')
        await expect(resolveAuthFromRequestDetailed(buildRequest('owner-liveness-secret'))).resolves.toMatchObject({ status: 'authenticated' })
        const healthyRead = emFindOne.getMockImplementation()!
        emFindOne.mockImplementation(async (...args: unknown[]) => {
          if (args[0] === User) throw Object.assign(new Error('connection unavailable'), { code: '53300' })
          return healthyRead(...args)
        })

        await expect(resolveAuthFromRequestDetailed(buildRequest('owner-liveness-secret'))).resolves.toEqual({ auth: null, status: 'error' })
        emFindOne.mockImplementation(healthyRead)
        await expect(resolveAuthFromRequestDetailed(buildRequest('owner-liveness-secret'))).resolves.toMatchObject({ status: 'authenticated' })
        expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
      })
    },
  )

  it('preserves regular creator-bound key authentication for deactivated owners in cold and warm caches', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    const { User } = await import('@open-mercato/core/modules/auth/data/entities')
    findApiKeyBySecret.mockResolvedValue({
      id: 'regular-inactive-creator', name: 'regular', tenantId: null, organizationId: null,
      createdBy: 'inactive-creator', rolesJson: [], expiresAt: null,
    })
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === ApiKey) return { expiresAt: null }
      if (entity === User) return { id: 'inactive-creator', tenantId: null, organizationId: null, isConfirmed: false }
      return null
    })

    const first = await getAuthFromRequest(buildRequest('regular-inactive-secret'))
    await expect(getAuthFromRequest(buildRequest('regular-inactive-secret'))).resolves.toEqual(first)
    expect(first).toMatchObject({ userId: 'inactive-creator', keyId: 'regular-inactive-creator' })
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    expect(emFindOne.mock.calls.filter(([entity]) => entity === User)).toHaveLength(1)
  })

  it('fully resolves cached principals whose session classification is unavailable', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getSharedApiKeyAuthCache } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
    getSharedApiKeyAuthCache().setSuccess('unclassified-secret', {
      sub: 'api_key:unclassified', isApiKey: true, keyId: 'unclassified',
      userId: 'inactive-owner', tenantId: null, orgId: null,
    }, null)
    findApiKeyBySecret.mockResolvedValue({
      id: 'unclassified', tenantId: null, organizationId: null, rolesJson: [],
      sessionUserId: 'inactive-owner', expiresAt: null,
    })
    emFindOne.mockResolvedValue(null)

    await expect(getAuthFromRequest(buildRequest('unclassified-secret'))).resolves.toBeNull()
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
  })

  it.each(['sessionTokenHash', 'sessionToken', 'sessionSecretEncrypted'] as const)(
    'denies a %s marker without a session user instead of falling back to the regular creator',
    async (marker) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      findApiKeyBySecret.mockResolvedValue({
        id: 'orphan-session', tenantId: null, organizationId: null, rolesJson: [],
        [marker]: 'session-marker', sessionUserId: null, createdBy: 'active-creator', expiresAt: null,
      })
      emFindOne.mockResolvedValue({ id: 'active-creator', tenantId: null, organizationId: null, isConfirmed: true })

      await expect(getAuthFromRequest(buildRequest('orphan-session-secret'))).resolves.toBeNull()
      expect(emFindOne).not.toHaveBeenCalled()
    },
  )

  it('caches negative lookups so invalid keys skip the bcrypt+DB path', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockResolvedValue(null)

    const first = await getAuthFromRequest(buildRequest('bad-secret'))
    const second = await getAuthFromRequest(buildRequest('bad-secret'))

    expect(first).toBeNull()
    expect(second).toBeNull()
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
  })

  it('invalidates cached entries once the API key is soft-deleted', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getSharedApiKeyAuthCache } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
    findApiKeyBySecret.mockResolvedValue({
      id: 'key-invalidate',
      name: 'cached',
      tenantId: null,
      organizationId: null,
      rolesJson: [],
      sessionUserId: null,
      createdBy: null,
      expiresAt: null,
      lastUsedAt: null,
    })

    await getAuthFromRequest(buildRequest('secret-invalidate'))
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)

    getSharedApiKeyAuthCache().invalidateByKeyId('key-invalidate')
    await getAuthFromRequest(buildRequest('secret-invalidate'))
    expect(findApiKeyBySecret).toHaveBeenCalledTimes(2)
  })

  describe.each(['unbound', 'creator-bound', 'session-bound', 'mcp-bound'] as const)('%s tenant liveness', (binding) => {
    let tenant: { id: string; isActive: boolean; deletedAt: Date | null } | null

    beforeEach(async () => {
      const [{ Tenant }, { User }, { ApiKey }] = await Promise.all([
        import('@open-mercato/core/modules/directory/data/entities'),
        import('@open-mercato/core/modules/auth/data/entities'),
        import('@open-mercato/core/modules/api_keys/data/entities'),
      ])
      tenant = { id: 'tenant-1', isActive: true, deletedAt: null }
      const keyRecord = {
        id: 'key-tenant-liveness',
        name: 'tenant liveness',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: [],
        sessionTokenHash: binding === 'session-bound' ? 'session-marker' : null,
        sessionUserId: binding === 'session-bound' || binding === 'mcp-bound' ? 'key-owner' : null,
        sessionSecretEncrypted: null,
          createdBy: binding === 'unbound' ? null : 'key-owner',
        expiresAt: null,
        lastUsedAt: null,
      }
      findApiKeyBySecret.mockResolvedValue(keyRecord)
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === ApiKey && where.id === keyRecord.id) return keyRecord
        if (entity === Tenant) {
          return tenant && where.id === tenant.id && where.isActive === tenant.isActive && where.deletedAt === tenant.deletedAt
            ? tenant
            : null
        }
        if (entity === User && where.id === 'key-owner') {
          return { id: 'key-owner', tenantId: 'tenant-1', organizationId: null, isConfirmed: true }
        }
        return null
      })
    })

    function setTenantState(state: 'active' | 'inactive' | 'deleted' | 'missing') {
      tenant = state === 'missing'
        ? null
        : { id: 'tenant-1', isActive: state !== 'inactive', deletedAt: state === 'deleted' ? new Date() : null }
    }

    it.each(['active', 'inactive', 'deleted', 'missing'] as const)('authenticates only an active existing tenant (%s)', async (state) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      setTenantState(state)

      const auth = await getAuthFromRequest(buildRequest('tenant-liveness-secret'))

      if (state === 'active') {
        expect(auth).toMatchObject({ keyId: 'key-tenant-liveness', tenantId: 'tenant-1' })
      } else {
        expect(auth).toBeNull()
        expect(emNativeUpdate).not.toHaveBeenCalled()
      }
    })

    it.each(['inactive', 'deleted', 'missing'] as const)('rejects a cached key immediately after its tenant becomes %s', async (state) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      await expect(getAuthFromRequest(buildRequest('tenant-liveness-secret'))).resolves.toMatchObject({
        keyId: 'key-tenant-liveness',
      })
      setTenantState(state)

      await expect(getAuthFromRequest(buildRequest('tenant-liveness-secret'))).resolves.toBeNull()

      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    })

    it('rechecks an active tenant while retaining the cached secret lookup', async () => {
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const first = await getAuthFromRequest(buildRequest('tenant-liveness-secret'))

      await expect(getAuthFromRequest(buildRequest('tenant-liveness-secret'))).resolves.toEqual(first)

      expect(first).toMatchObject({ keyId: 'key-tenant-liveness' })
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
      expect(emFindOne).toHaveBeenCalledWith(Tenant, { id: 'tenant-1', deletedAt: null, isActive: true })
      expect(emFindOne.mock.calls.filter((call) => call[0] === Tenant)).toHaveLength(2)
    })

    it('reports cached tenant-check database unavailability without poisoning the cache', async () => {
      const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
      await expect(resolveAuthFromRequestDetailed(buildRequest('tenant-liveness-secret'))).resolves.toMatchObject({
        status: 'authenticated',
      })
      emFindOne.mockRejectedValueOnce(Object.assign(new Error('connection unavailable'), { code: '53300' }))

      await expect(resolveAuthFromRequestDetailed(buildRequest('tenant-liveness-secret'))).resolves.toEqual({
        auth: null,
        status: 'error',
      })
      await expect(resolveAuthFromRequestDetailed(buildRequest('tenant-liveness-secret'))).resolves.toMatchObject({
        status: 'authenticated',
      })
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    })
  })

  describe('super-admin bit stays bounded by the effective key scope', () => {
    async function resolveWithSuperAdminRole(input: {
      secret: string
      keyId: string
      keyOrganizationId: string | null
      aclOrganizations: string[] | null
    }) {
      const { Role, RoleAcl } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Organization, Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      // A creator-less key is validated against a live tenant (and organization when bound).
      emFindOne.mockImplementation(async (entity: unknown) => {
        if (entity === Tenant) return { id: 'tenant-1' }
        if (entity === Organization) return { id: input.keyOrganizationId, tenant: { id: 'tenant-1' } }
        return null
      })
      findApiKeyBySecret.mockResolvedValue({
        id: input.keyId,
        name: 'super admin key',
        tenantId: 'tenant-1',
        organizationId: input.keyOrganizationId,
        rolesJson: ['role-super'],
        sessionTokenHash: null,
        sessionUserId: null,
        sessionSecretEncrypted: null,
          createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
      })
      emFind.mockImplementation(async (entity: unknown) => {
        if (entity === Role) return [{ id: 'role-super', name: 'privileged', deletedAt: null }]
        if (entity === RoleAcl) {
          return [{ isSuperAdmin: true, organizationsJson: input.aclOrganizations }]
        }
        return []
      })
      return getAuthFromRequest(buildRequest(input.secret))
    }

    it('withholds it from an organization-bound key even when a role grants it', async () => {
      // Generic guards trust this bit before live RBAC, so an organization-restricted key must
      // never take super-admin shortcuts outside its own scope.
      const auth = await resolveWithSuperAdminRole({
        secret: 'super-bound',
        keyId: 'key-super-bound',
        keyOrganizationId: 'org-1',
        aclOrganizations: null,
      })

      expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: false })
    })

    it('withholds it when the granting role ACL is itself organization-restricted', async () => {
      const auth = await resolveWithSuperAdminRole({
        secret: 'super-restricted',
        keyId: 'key-super-restricted',
        keyOrganizationId: null,
        aclOrganizations: ['org-1'],
      })

      expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: false })
    })

    it('withholds it when the granting role ACL has an empty deny-all organization list', async () => {
      const auth = await resolveWithSuperAdminRole({
        secret: 'super-empty-orgs',
        keyId: 'key-super-empty-orgs',
        keyOrganizationId: null,
        aclOrganizations: [],
      })

      expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: false })
    })

    it('grants it for an unbound key with an unrestricted role grant', async () => {
      const auth = await resolveWithSuperAdminRole({
        secret: 'super-global',
        keyId: 'key-super-global',
        keyOrganizationId: null,
        aclOrganizations: null,
      })

      expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: true })
    })

    it('grants it for an unbound key whose role ACL uses the __all__ sentinel', async () => {
      const auth = await resolveWithSuperAdminRole({
        secret: 'super-all-sentinel',
        keyId: 'key-super-all-sentinel',
        keyOrganizationId: null,
        aclOrganizations: ['__all__'],
      })

      expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: true })
    })

    it.each([null, '   '])('withholds it from a tenant-less API key (%j) without querying RoleAcl (#5580)', async (tenantId) => {
      const { Role, RoleAcl } = await import('@open-mercato/core/modules/auth/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      findApiKeyBySecret.mockResolvedValue({
        id: `key-no-tenant-${tenantId === null ? 'null' : 'ws'}`,
        name: 'tenantless key',
        tenantId,
        organizationId: null,
        rolesJson: ['role-super'],
        sessionTokenHash: null,
        sessionUserId: null,
        sessionSecretEncrypted: null,
          createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
      })
      emFindOne.mockImplementation(async (entity: unknown) => {
        if (entity === Tenant) return tenantId ? { id: tenantId } : null
        return null
      })
      emFind.mockImplementation(async (entity: unknown) => {
        if (entity === Role) return [{ id: 'role-super', name: 'privileged', deletedAt: null }]
        if (entity === RoleAcl) return [{ isSuperAdmin: true, organizationsJson: null }]
        return []
      })

      const auth = await getAuthFromRequest(buildRequest(`super-no-tenant-${tenantId === null ? 'null' : 'ws'}`))

      expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: false, tenantId })
      expect(emFind.mock.calls.some(([entity]) => entity === RoleAcl)).toBe(false)
    })

    it('scopes the RoleAcl super-admin probe by the key tenantId on both RoleAcl and Role (#5580)', async () => {
      const { RoleAcl } = await import('@open-mercato/core/modules/auth/data/entities')
      await resolveWithSuperAdminRole({
        secret: 'super-tenant-scoped-probe',
        keyId: 'key-tenant-scoped-probe',
        keyOrganizationId: null,
        aclOrganizations: null,
      })

      const roleAclCall = emFind.mock.calls.find(([entity]) => entity === RoleAcl)
      expect(roleAclCall?.[1]).toMatchObject({
        tenantId: 'tenant-1',
        isSuperAdmin: true,
        deletedAt: null,
        role: {
          id: { $in: ['role-super'] },
          tenantId: 'tenant-1',
          deletedAt: null,
        },
      })
    })
  })

  it.each([false, true])('projects super-admin only from a live role (deleted: %s)', async (deleted) => {
    const { Role, RoleAcl } = await import('@open-mercato/core/modules/auth/data/entities')
    const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const role = { id: 'role-life', name: 'privileged', deletedAt: deleted ? new Date() : null }
    findApiKeyBySecret.mockResolvedValue({ id: 'key-role-life', tenantId: 'tenant-1', organizationId: null, rolesJson: [role.id], createdBy: null, expiresAt: null })
    emFindOne.mockImplementation(async (entity: unknown) => entity === Tenant ? { id: 'tenant-1' } : null)
    emFind.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Role) return deleted ? [] : [role]
      if (entity === RoleAcl) {
        const relation = where.role as { $in?: string[]; id?: { $in: string[] }; deletedAt?: Date | null }
        const ids = relation.$in ?? relation.id?.$in ?? []
        if (!ids.includes(role.id) || (relation.deletedAt === null && deleted)) return []
        return [{ isSuperAdmin: true, organizationsJson: null }]
      }
      return []
    })
    const auth = await getAuthFromRequest(buildRequest('role-life-secret'))
    expect(auth).toMatchObject({ isApiKey: true, isSuperAdmin: !deleted })
    if (deleted) expect(auth?.roles).not.toContain('privileged')
  })

  describe('session owner eligibility checkers (SSO deactivation)', () => {
    afterEach(async () => {
      const { resetSessionOwnerEligibilityCheckersForTests } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
      resetSessionOwnerEligibilityCheckersForTests()
    })

    it.each(['mcp-key', 'ephemeral-session'] as const)(
      'denies %s keys on cold lookup and across independently prewarmed caches when a checker rejects the owner',
      async (kind) => {
        const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
        const cacheModule = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
        const { registerSessionOwnerEligibilityChecker } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
        const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
        const { User } = await import('@open-mercato/core/modules/auth/data/entities')
        const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')

        let ssoDeactivated = false
        const checker = jest.fn(async () => !ssoDeactivated)
        registerSessionOwnerEligibilityChecker('sso', checker)

        const keyRecord = {
          id: `key-sso-${kind}`,
          name: `SSO ${kind}`,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          rolesJson: [],
          sessionUserId: 'sso-owner-1',
          ...(kind === 'ephemeral-session' ? { sessionTokenHash: 'sess-hash-1' } : {}),
          createdBy: 'sso-owner-1',
          expiresAt: kind === 'ephemeral-session' ? new Date(Date.now() + 30 * 60_000) : null,
        }
        findApiKeyBySecret.mockResolvedValue(keyRecord)
        emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
          if (entity === ApiKey && where.id === keyRecord.id) return keyRecord
          if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
          if (entity === User && where.id === 'sso-owner-1') {
            return { id: 'sso-owner-1', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null }
          }
          return null
        })

        const caches = [cacheModule.createApiKeyAuthCache(), cacheModule.createApiKeyAuthCache()]
        const cacheSpy = jest.spyOn(cacheModule, 'getSharedApiKeyAuthCache')
        try {
          for (const cache of caches) {
            cacheSpy.mockReturnValue(cache)
            await expect(getAuthFromRequest(buildRequest(`sso-secret-${kind}`))).resolves.toMatchObject({
              keyId: keyRecord.id,
              userId: 'sso-owner-1',
            })
          }

          ssoDeactivated = true

          for (const cache of caches) {
            cacheSpy.mockReturnValue(cache)
            await expect(getAuthFromRequest(buildRequest(`sso-secret-${kind}`))).resolves.toBeNull()
          }
          expect(checker).toHaveBeenCalledWith(expect.anything(), {
            userId: 'sso-owner-1',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          })
          // Cold lookup after deactivation must also be denied without updating lastUsedAt
          emNativeUpdate.mockClear()
          cacheSpy.mockReturnValue(cacheModule.createApiKeyAuthCache())
          await expect(getAuthFromRequest(buildRequest(`sso-secret-${kind}-cold`))).resolves.toBeNull()
          expect(emNativeUpdate).not.toHaveBeenCalled()
        } finally {
          cacheSpy.mockRestore()
        }
      },
    )

    it('invokes session-owner eligibility checkers only once per request even when rolesJson is non-empty', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { registerSessionOwnerEligibilityChecker } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
      const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
      const { Role, User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')

      const checker = jest.fn(async () => true)
      registerSessionOwnerEligibilityChecker('sso', checker)

      const keyRecord = {
        id: 'key-sso-once',
        name: 'SSO once',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: ['role-1'],
        sessionUserId: 'sso-owner-1',
        createdBy: 'sso-owner-1',
        expiresAt: null,
      }
      findApiKeyBySecret.mockResolvedValue(keyRecord)
      findWithDecryption.mockResolvedValue([{ role: { id: 'role-1' } }])
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === ApiKey && where.id === keyRecord.id) return keyRecord
        if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
        if (entity === User && where.id === 'sso-owner-1') {
          return { id: 'sso-owner-1', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null }
        }
        return null
      })
      emFind.mockImplementation(async (entity: unknown) => {
        if (entity === Role) return [{ id: 'role-1', name: 'admin', deletedAt: null }]
        return []
      })

      await expect(getAuthFromRequest(buildRequest('sso-once-secret'))).resolves.toMatchObject({
        keyId: keyRecord.id,
        userId: 'sso-owner-1',
        roles: ['admin'],
      })
      expect(checker).toHaveBeenCalledTimes(1)
    })

    it('keeps regular creator-bound API keys working even when a session-owner checker rejects', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { registerSessionOwnerEligibilityChecker } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
      const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
      const { User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')

      const checker = jest.fn(async () => false)
      registerSessionOwnerEligibilityChecker('sso', checker)

      findApiKeyBySecret.mockResolvedValue({
        id: 'key-regular-sso',
        name: 'Regular key',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: [],
        sessionUserId: null,
        createdBy: 'sso-owner-1',
        expiresAt: null,
      })
      emFindOne.mockImplementation(async (entity: unknown) => {
        if (entity === ApiKey) return { expiresAt: null }
        if (entity === Tenant) return { id: 'tenant-1' }
        if (entity === User) return { id: 'sso-owner-1', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null }
        return null
      })

      await expect(getAuthFromRequest(buildRequest('regular-sso-secret'))).resolves.toMatchObject({
        keyId: 'key-regular-sso',
        userId: 'sso-owner-1',
      })
      expect(checker).not.toHaveBeenCalled()
    })

    it('returns retryable error status without poisoning cache when an eligibility checker hits a transient DB failure', async () => {
      const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
      const { registerSessionOwnerEligibilityChecker } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
      const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
      const { User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')

      let failTransiently = false
      registerSessionOwnerEligibilityChecker('sso', async () => {
        if (failTransiently) {
          throw Object.assign(new Error('connection pool exhausted'), { code: '53300' })
        }
        return true
      })

      const keyRecord = {
        id: 'key-sso-transient',
        name: 'Transient SSO key',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: [],
        sessionUserId: 'sso-owner-1',
        createdBy: 'sso-owner-1',
        expiresAt: null,
      }
      findApiKeyBySecret.mockResolvedValue(keyRecord)
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === ApiKey && where.id === keyRecord.id) return keyRecord
        if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
        if (entity === User && where.id === 'sso-owner-1') {
          return { id: 'sso-owner-1', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null }
        }
        return null
      })

      await expect(resolveAuthFromRequestDetailed(buildRequest('sso-transient-secret'))).resolves.toMatchObject({ status: 'authenticated' })
      failTransiently = true
      await expect(resolveAuthFromRequestDetailed(buildRequest('sso-transient-secret'))).resolves.toEqual({ auth: null, status: 'error' })
      failTransiently = false
      await expect(resolveAuthFromRequestDetailed(buildRequest('sso-transient-secret'))).resolves.toMatchObject({ status: 'authenticated' })
    })
  })

  describe('actingUserId-bound keys (#13909)', () => {
    it('authenticates an actingUserId key without session-key org coupling or role-only superadmin', async () => {
      const { Role, RoleAcl, User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const record = {
        id: 'key-acting-1',
        name: '__workflow_inst-1__',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-super'],
        sessionTokenHash: null,
        sessionUserId: null,
        actingUserId: 'acting-user-1',
        createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
      }
      findApiKeyBySecret.mockResolvedValue(record)
      emFind.mockImplementation(async (entity: unknown) => {
        if (entity === Role) return [{ id: 'role-super', name: 'superadmin', deletedAt: null }]
        if (entity === RoleAcl) return [{ isSuperAdmin: true, organizationsJson: null }]
        return []
      })
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
        if (entity === User && where.id === 'acting-user-1') {
          return { id: 'acting-user-1', tenantId: 'tenant-1', organizationId: 'org-other', isConfirmed: false }
        }
        return null
      })

      const auth = await getAuthFromRequest(buildRequest('acting-super-secret'))

      expect(auth).toMatchObject({
        sub: 'api_key:key-acting-1',
        tenantId: 'tenant-1',
        orgId: null,
        isApiKey: true,
        isSuperAdmin: false,
        roles: ['superadmin'],
      })
      expect(auth?.userId).toBeUndefined()
      expect(emFind.mock.calls.some(([entity]) => entity === RoleAcl)).toBe(false)
    })

    it('bypasses the regular API-key cache so deleting the acting user denies immediately', async () => {
      const { User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Organization, Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      let actingUserAlive = true
      findApiKeyBySecret.mockResolvedValue({
        id: 'key-acting-live',
        name: '__workflow_inst-live__',
        tenantId: 'tenant-1',
        organizationId: 'org-2',
        rolesJson: [],
        sessionUserId: null,
        actingUserId: 'acting-user-live',
        createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
      })
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
        if (entity === Organization && where.id === 'org-2') return { id: 'org-2', tenant: { id: 'tenant-1' } }
        if (entity === User && where.id === 'acting-user-live') {
          return actingUserAlive ? { id: 'acting-user-live', tenantId: 'tenant-1', organizationId: 'org-1' } : null
        }
        return null
      })

      await expect(getAuthFromRequest(buildRequest('acting-live-secret'))).resolves.toMatchObject({
        sub: 'api_key:key-acting-live',
        tenantId: 'tenant-1',
        orgId: 'org-2',
      })
      actingUserAlive = false
      await expect(getAuthFromRequest(buildRequest('acting-live-secret'))).resolves.toBeNull()
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(2)
    })

    it.each([
      { label: 'blank actingUserId', patch: { actingUserId: '   ', sessionUserId: null } },
      { label: 'non-string actingUserId', patch: { actingUserId: 123 as unknown as string, sessionUserId: null } },
      { label: 'missing tenantId', patch: { actingUserId: 'acting-1', tenantId: null, sessionUserId: null } },
      { label: 'conflicting sessionUserId and actingUserId', patch: { actingUserId: 'acting-1', sessionUserId: 'session-2' } },
      { label: 'session marker with missing sessionUserId and actingUserId', patch: { sessionTokenHash: 'tok-hash', sessionUserId: null, actingUserId: 'acting-1' } },
    ])('fails closed and caches miss for $label', async ({ label, patch }) => {
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      findApiKeyBySecret.mockResolvedValue({
        id: 'key-acting-bad',
        name: '__workflow_inst-bad__',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: [],
        createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
        ...patch,
      })
      emFindOne.mockImplementation(async (entity: unknown) => (entity === Tenant ? { id: 'tenant-1' } : null))

      const secret = `acting-bad-${label}`
      await expect(getAuthFromRequest(buildRequest(secret))).resolves.toBeNull()
      await expect(getAuthFromRequest(buildRequest(secret))).resolves.toBeNull()
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    })

    it('trims padded actingUserId and fails closed with cached miss if acting user belongs to another tenant', async () => {
      const { User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Organization, Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      let userTenantId = 'tenant-1'
      findApiKeyBySecret.mockResolvedValue({
        id: 'key-acting-trim',
        name: '__workflow_inst-trim__',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: [],
        sessionUserId: null,
        actingUserId: '  acting-user-trim  ',
        createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
      })
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
        if (entity === Organization && where.id === 'org-1') return { id: 'org-1', tenant: { id: 'tenant-1' } }
        if (entity === User && where.id === 'acting-user-trim') {
          return { id: 'acting-user-trim', tenantId: userTenantId, organizationId: 'org-home' }
        }
        return null
      })

      await expect(getAuthFromRequest(buildRequest('acting-trim-ok'))).resolves.toMatchObject({
        sub: 'api_key:key-acting-trim',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      expect(emFindOne).toHaveBeenCalledWith(
        User,
        { id: 'acting-user-trim', tenantId: 'tenant-1', deletedAt: null },
        { refresh: true },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )

      findApiKeyBySecret.mockClear()
      userTenantId = 'tenant-other'
      await expect(getAuthFromRequest(buildRequest('acting-foreign-tenant'))).resolves.toBeNull()
      await expect(getAuthFromRequest(buildRequest('acting-foreign-tenant'))).resolves.toBeNull()
      expect(findApiKeyBySecret).toHaveBeenCalledTimes(1)
    })

    it('allows a session-bound key when sessionUserId and actingUserId match after trimming', async () => {
      const { User } = await import('@open-mercato/core/modules/auth/data/entities')
      const { Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      findApiKeyBySecret.mockResolvedValue({
        id: 'key-session-acting-match',
        name: '__session_match__',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: [],
        sessionTokenHash: 'session-hash-1',
        sessionUserId: '  shared-owner  ',
        actingUserId: 'shared-owner',
        createdBy: null,
        expiresAt: null,
        lastUsedAt: null,
      })
      emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Tenant && where.id === 'tenant-1') return { id: 'tenant-1' }
        if (entity === User && where.id === 'shared-owner') {
          return { id: 'shared-owner', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true }
        }
        return null
      })

      await expect(getAuthFromRequest(buildRequest('session-acting-match-secret'))).resolves.toMatchObject({
        sub: 'api_key:key-session-acting-match',
        userId: 'shared-owner',
        tenantId: 'tenant-1',
        orgId: 'org-1',
        isSuperAdmin: false,
      })
    })
  })
})
