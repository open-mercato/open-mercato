/** @jest-environment node */

import { features } from '../../acl'
import { RoleAcl, User } from '@open-mercato/core/modules/auth/data/entities'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const secretFixture = { secret: 'omk_test.secret', prefix: 'omk_testpref' }

type QueueEntry = { entity?: unknown }
type OrmEntityInput = { data: Record<string, unknown>; [key: string]: unknown }
type DeleteOrmEntityInput = { where: Record<string, unknown>; [key: string]: unknown }

interface MockEntityManager {
  findOne: jest.Mock<Promise<unknown>, [unknown, Record<string, unknown>?]>
  find: jest.Mock<Promise<unknown[]>, [unknown, Record<string, unknown>?]>
  fork: jest.Mock<MockEntityManager, []>
  transactional: jest.Mock<Promise<unknown>, [(em: MockEntityManager) => Promise<unknown>]>
}

interface MockDataEngine {
  __queue: QueueEntry[]
  createOrmEntity: jest.Mock<Promise<Record<string, unknown>>, [OrmEntityInput]>
  deleteOrmEntity: jest.Mock<Promise<Record<string, unknown> | null>, [DeleteOrmEntityInput]>
  emitOrmEntityEvent: jest.Mock<Promise<void>, [QueueEntry | undefined]>
  markOrmEntityChange: jest.Mock<void, [QueueEntry | undefined]>
  flushOrmEntityChanges: jest.Mock<Promise<void>, []>
}

type MockAcl = { isSuperAdmin: boolean; features?: string[]; organizations?: string[] | null }

interface MockRbacService {
  invalidateUserCache: jest.Mock<Promise<void>, [string]>
  loadAcl: jest.Mock<Promise<MockAcl | null>, [string, { tenantId: string | null; organizationId: string | null }]>
}

interface MockContainer {
  resolve: jest.Mock<unknown, [string]>
}

interface MockCommandBus {
  execute: jest.Mock<Promise<{ result: Record<string, unknown>; logEntry: null }>, [string, Record<string, unknown>]>
}

const queue: QueueEntry[] = []

const mockGetAuthFromCookies = jest.fn()
const mockGetAuthFromRequest = jest.fn()
const mockResolveScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)
const mockEm: MockEntityManager = {
  findOne: jest.fn<Promise<unknown>, [unknown, Record<string, unknown>?]>(),
  find: jest.fn<Promise<unknown[]>, [unknown, Record<string, unknown>?]>(),
  fork: jest.fn<MockEntityManager, []>(),
  transactional: jest.fn<Promise<unknown>, [(em: MockEntityManager) => Promise<unknown>]>(
    async (fn) => fn(mockEm),
  ),
}
const mockDataEngine: MockDataEngine = {
  __queue: queue,
  createOrmEntity: jest.fn<Promise<Record<string, unknown>>, [OrmEntityInput]>(),
  deleteOrmEntity: jest.fn<Promise<Record<string, unknown> | null>, [DeleteOrmEntityInput]>(),
  emitOrmEntityEvent: jest.fn<Promise<void>, [QueueEntry | undefined]>(),
  markOrmEntityChange: jest.fn<void, [QueueEntry | undefined]>(),
  flushOrmEntityChanges: jest.fn<Promise<void>, []>(),
}
const mockFindOneWithDecryption = jest.fn()
const mockRbac: MockRbacService = {
  invalidateUserCache: jest.fn<Promise<void>, [string]>(),
  loadAcl: jest.fn<Promise<MockAcl | null>, [string, { tenantId: string | null; organizationId: string | null }]>(),
}
const mockCommandBus: MockCommandBus = {
  execute: jest.fn(),
}
const mockContainer: MockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'dataEngine') return mockDataEngine
    if (token === 'rbacService') return mockRbac
    if (token === 'commandBus') return mockCommandBus
    return undefined
  }),
}
const mockHashApiKey = jest.fn<Promise<string>, [string]>((secret) => Promise.resolve(`hashed:${secret}`))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: jest.fn(() => mockGetAuthFromCookies()),
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args) => mockResolveScope(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope) => mockIsSelectionRejectedByFeatureScope(scope)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const { createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
  return {
    resolveTranslations: jest.fn(async () => ({ translate: createFallbackTranslator({}) })),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('../../services/apiKeyService', () => {
  const actual = jest.requireActual('../../services/apiKeyService')
  return {
    ...actual,
    generateApiKeySecret: jest.fn(() => secretFixture),
    hashApiKey: jest.fn((secret: string) => mockHashApiKey(secret)),
  }
})

type RouteModule = typeof import('../keys/route')
let routeMetadata: RouteModule['metadata']
let postHandler: RouteModule['POST']
let deleteHandler: RouteModule['DELETE']

beforeAll(async () => {
  const routeModule = await import('../keys/route')
  routeMetadata = routeModule.metadata
  postHandler = routeModule.POST
  deleteHandler = routeModule.DELETE
})

describe('API Keys route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockDataEngine.__queue.length = 0
    mockFindOneWithDecryption.mockReset()
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === User
        ? {
            tenantId: '123e4567-e89b-12d3-a456-426614174000',
            organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          }
        : null
    ))
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.transactional.mockImplementation((cb) => cb(mockEm))
    mockCommandBus.execute.mockImplementation(async (commandId, options) => {
      if (commandId !== 'api_keys.keys.create') return { result: { id: 'key-1' }, logEntry: null }
      const input = options.input as {
        name: string
        description?: string | null
        tenantId: string | null
        organizationId: string | null
        roleIds: string[]
      }
      return {
        result: {
          id: 'key-1',
          name: input.name,
          keyPrefix: secretFixture.prefix,
          secret: secretFixture.secret,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          roles: input.roleIds.map((id) => ({ id, name: id === 'role-123' ? 'Manager' : null })),
        },
        logEntry: null,
      }
    })
    mockGetAuthFromCookies.mockResolvedValue({
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
    })
    mockResolveScope.mockResolvedValue({
      selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    })
    mockEm.findOne.mockResolvedValue(null)
    mockEm.find.mockImplementation(async (_entity: unknown, criteria: Record<string, unknown> = {}) => {
      const nameValue = typeof criteria.name === 'string' ? criteria.name : null
      if (nameValue && nameValue.toLowerCase() === 'manager') {
        return [
          {
            id: 'role-123',
            name: 'Manager',
            tenantId: '123e4567-e89b-12d3-a456-426614174000',
          },
        ]
      }
      if (criteria && typeof criteria === 'object' && 'id' in criteria) {
        const idCandidate = (criteria as { id?: unknown }).id
        if (idCandidate && typeof idCandidate === 'object' && '$in' in idCandidate) {
          const ids = (idCandidate as { $in?: unknown }).$in
          if (Array.isArray(ids)) {
            return ids.map((id) => ({
              id: String(id),
              name: id === 'role-123' ? 'Manager' : null,
              tenantId: '123e4567-e89b-12d3-a456-426614174000',
            }))
          }
        }
      }
      return []
    })
    mockDataEngine.createOrmEntity.mockImplementation(async ({ data }: OrmEntityInput) => ({
      id: 'key-1',
      ...data,
    }))
    mockDataEngine.deleteOrmEntity.mockResolvedValue(null)
    mockDataEngine.emitOrmEntityEvent.mockResolvedValue(undefined)
    mockDataEngine.markOrmEntityChange.mockImplementation((entry: QueueEntry | undefined) => {
      if (!entry?.entity) return
      mockDataEngine.__queue.push(entry)
    })
    mockDataEngine.flushOrmEntityChanges.mockImplementation(async () => {
      while (mockDataEngine.__queue.length > 0) {
        const next = mockDataEngine.__queue.shift()
        await mockDataEngine.emitOrmEntityEvent(next)
      }
    })
    mockRbac.invalidateUserCache.mockReset()
    mockRbac.invalidateUserCache.mockResolvedValue(undefined)
    mockRbac.loadAcl.mockReset()
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockHashApiKey.mockClear()
  })

  it('exports the expected ACL features', () => {
    const featureIds = features.map((entry) => entry.id)
    expect(featureIds).toEqual(expect.arrayContaining(['api_keys.view', 'api_keys.create', 'api_keys.delete']))
  })

  it('declares authorization metadata for GET/POST/DELETE', () => {
    expect(routeMetadata.GET?.requireAuth).toBe(true)
    expect(routeMetadata.GET?.requireFeatures).toEqual(['api_keys.view'])
    expect(routeMetadata.POST?.requireAuth).toBe(true)
    expect(routeMetadata.POST?.requireFeatures).toEqual(['api_keys.create'])
    expect(routeMetadata.DELETE?.requireAuth).toBe(true)
    expect(routeMetadata.DELETE?.requireFeatures).toEqual(['api_keys.delete'])
  })

  it('creates API keys with organization scope, hashed secret, and role mapping', async () => {
    const body = {
      name: 'Integration key',
      description: 'Machine access',
      roles: ['manager'],
    }
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    expect(res.status).toBe(201)
    const payload = await res.json()
    expect(payload).toMatchObject({
      id: 'key-1',
      name: 'Integration key',
      keyPrefix: secretFixture.prefix,
      secret: secretFixture.secret,
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
    })
    expect(payload.roles).toEqual([{ id: 'role-123', name: 'Manager' }])
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.create',
      expect.objectContaining({
        input: expect.objectContaining({
          name: 'Integration key',
          description: 'Machine access',
          organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
          roleIds: ['role-123'],
        }),
      }),
    )
  })

  it('preserves an explicit null organization for a tenant-scoped API key', async () => {
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null })
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Tenant key',
          organizationId: null,
          roles: ['manager'],
        }),
      }),
    )

    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toMatchObject({ organizationId: null })
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.create',
      expect.objectContaining({ input: expect.objectContaining({ organizationId: null }) }),
    )
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      User,
      { id: 'user-1', tenantId: '123e4567-e89b-12d3-a456-426614174000', deletedAt: null },
      { fields: ['tenantId', 'organizationId'] },
      { tenantId: '123e4567-e89b-12d3-a456-426614174000', organizationId: null },
    )
  })

  it.each([
    ['explicit foreign tenant', {
      tenantId: '223e4567-e89b-12d3-a456-426614174000',
      organizationId: null,
    }, {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }, '223e4567-e89b-12d3-a456-426614174000'],
    ['selected-tenant override', {
      organizationId: null,
    }, {
      sub: 'user-1',
      tenantId: '223e4567-e89b-12d3-a456-426614174000',
      actorTenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }, '223e4567-e89b-12d3-a456-426614174000'],
    ['explicit null tenant', {
      tenantId: null,
      organizationId: null,
    }, {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }, null],
    ['explicit foreign tenant with role token', {
      tenantId: '223e4567-e89b-12d3-a456-426614174000',
      organizationId: null,
      roles: ['manager'],
    }, {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }, '223e4567-e89b-12d3-a456-426614174000'],
    ['explicit null tenant with role token', {
      tenantId: null,
      organizationId: null,
      roles: ['manager'],
    }, {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }, null],
    ['explicit foreign tenant with organization', {
      tenantId: '223e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }, {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }, '223e4567-e89b-12d3-a456-426614174000'],
  ])('rejects cross-tenant API key creation (%s) before saving or returning a secret', async (_label, input, auth, targetTenantId) => {
    mockGetAuthFromCookies.mockResolvedValue(auth)
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    mockResolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null })
    mockFindOneWithDecryption.mockResolvedValue(null)

    const response = await postHandler(new Request('http://localhost/api/api_keys/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Cross-tenant tenant-wide key', ...input }),
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'api_keys.errors.tenantMustMatchCreator',
      fieldErrors: { tenantId: 'api_keys.errors.tenantMustMatchCreator' },
    })
    if (targetTenantId) {
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        User,
        { id: auth.sub, tenantId: targetTenantId, deletedAt: null },
        { fields: ['tenantId', 'organizationId'] },
        { tenantId: targetTenantId, organizationId: null },
      )
    } else {
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    }
    expect(mockEm.find).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects tenant-wide creation when the resolved creator belongs to another tenant', async () => {
    const auth = {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }
    mockGetAuthFromCookies.mockResolvedValue(auth)
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    mockResolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === User
        ? {
            tenantId: '123e4567-e89b-12d3-a456-426614174000',
            organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          }
        : null
    ))

    const response = await postHandler(new Request('http://localhost/api/api_keys/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Mismatched creator tenant key',
        tenantId: '223e4567-e89b-12d3-a456-426614174000',
        organizationId: null,
      }),
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'api_keys.errors.tenantMustMatchCreator',
      fieldErrors: { tenantId: 'api_keys.errors.tenantMustMatchCreator' },
    })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('allows own-tenant tenant-wide creation for a superadmin with uppercase tenantId', async () => {
    const superAdminAuth = {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }
    mockGetAuthFromCookies.mockResolvedValueOnce(superAdminAuth)
    mockGetAuthFromRequest.mockResolvedValueOnce(superAdminAuth)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] })

    const response = await postHandler(new Request('http://localhost/api/api_keys/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Own-tenant superadmin key',
        tenantId: '123E4567-E89B-12D3-A456-426614174000',
        organizationId: null,
        roles: ['manager'],
      }),
    }))

    expect(response.status).toBe(201)
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.create',
      expect.objectContaining({
        input: expect.objectContaining({
          organizationId: null,
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
          roleIds: ['role-123'],
        }),
      }),
    )
  })

  it('keeps non-superadmin cross-tenant creation forbidden', async () => {
    const response = await postHandler(new Request('http://localhost/api/api_keys/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Forbidden cross-tenant key',
        tenantId: '223e4567-e89b-12d3-a456-426614174000',
        organizationId: null,
      }),
    }))

    expect(response.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['inherited', {}, false],
    ['explicit', { organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, false],
    ['superadmin', { organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, true],
  ])('rejects an unusable %s organization before saving or returning a key', async (_selection, input, isSuperAdmin) => {
    const auth = {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      actorOrgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      isSuperAdmin,
    }
    mockGetAuthFromCookies.mockResolvedValue(auth)
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin })
    mockResolveScope.mockResolvedValue({
      selectedId: auth.orgId,
      filterIds: [auth.orgId],
      allowedIds: null,
    })

    const response = await postHandler(new Request('http://localhost/api/api_keys/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Unusable organization key', ...input }),
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'api_keys.errors.organizationMustMatchCreator',
      fieldErrors: { organizationId: 'api_keys.errors.organizationMustMatchCreator' },
    })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      User,
      { id: auth.sub, tenantId: auth.tenantId, deletedAt: null },
      { fields: ['tenantId', 'organizationId'] },
      { tenantId: auth.tenantId, organizationId: null },
    )
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('accepts an uppercase UUID for the creator organization', async () => {
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null })
    const response = await postHandler(new Request('http://localhost/api/api_keys/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Own organization key', organizationId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }),
    }))

    expect(response.status).toBe(201)
    expect(mockCommandBus.execute).toHaveBeenCalledWith('api_keys.keys.create', expect.anything())
  })

  it('rejects a tenant-scoped API key when the actor has an organization allowlist', async () => {
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Over-broad tenant key', organizationId: null }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: 'Organization out of scope' })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects role-backed API keys when the requested role grants features outside the actor ACL', async () => {
    mockRbac.loadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['api_keys.create'],
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) {
        return {
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
          organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        }
      }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['auth.*'],
          organizationsJson: null,
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
        }
      }
      return null
    })

    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Escalating key',
          roles: ['manager'],
        }),
      }),
    )
    const payload = await res.json()

    expect(res.status).toBe(403)
    expect(payload.error).toContain('Cannot grant feature wildcard auth.*')
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects creation when organization is outside the allowed scope', async () => {
    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    })
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Forbidden key',
          organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      }),
    )
    expect(res.status).toBe(403)
    const payload = await res.json()
    expect(payload.error).toBe('Organization out of scope')
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('denies creation when the resolved organization allowlist is empty', async () => {
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] })
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Deny-all key',
          organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      }),
    )
    expect(res.status).toBe(403)
    const payload = await res.json()
    expect(payload.error).toBe('Organization out of scope')
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('denies tenant-wide creation for an organization-restricted principal', async () => {
    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    })
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Tenant-wide key' }),
      }),
    )
    expect(res.status).toBe(403)
    const payload = await res.json()
    expect(payload.error).toBe('Organization out of scope')
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('preserves unrestricted (null allowlist) creation for a non-superadmin', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null })
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Unrestricted key',
          organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      }),
    )
    expect(res.status).toBe(201)
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.create',
      expect.objectContaining({
        input: expect.objectContaining({ organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
      }),
    )
  })

  it('allows a superadmin to create in their own organization despite an empty allowlist', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })
    const superAdminAuth = {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }
    mockGetAuthFromCookies.mockResolvedValueOnce(superAdminAuth)
    mockGetAuthFromRequest.mockResolvedValueOnce(superAdminAuth)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] })
    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Superadmin key',
          organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      }),
    )
    expect(res.status).toBe(201)
    expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('denies deletion when the resolved organization allowlist is empty', async () => {
    const record = {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deletedAt: null,
    }
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] })
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockDataEngine.deleteOrmEntity.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Not found' }))

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=11111111-1111-4111-8111-111111111111', { method: 'DELETE' }),
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.delete',
      expect.objectContaining({ input: { id: '11111111-1111-4111-8111-111111111111' } }),
    )
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it('deletes an API key in an allowed organization', async () => {
    const record = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deletedAt: null,
    }
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockDataEngine.deleteOrmEntity.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockResolvedValueOnce({ result: { id: record.id }, logEntry: null })

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=22222222-2222-4222-8222-222222222222', { method: 'DELETE' }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.delete',
      expect.objectContaining({ input: { id: record.id } }),
    )
  })

  it('returns the same not-found response for a foreign organization without mutation', async () => {
    const record = {
      id: '33333333-3333-4333-8333-333333333333',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deletedAt: null,
    }
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Not found' }))

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=33333333-3333-4333-8333-333333333333', { method: 'DELETE' }),
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it('allows a superadmin to delete across organizations', async () => {
    const record = {
      id: '44444444-4444-4444-8444-444444444444',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deletedAt: null,
    }
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] })
    mockRbac.loadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockDataEngine.deleteOrmEntity.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockResolvedValueOnce({ result: { id: record.id }, logEntry: null })

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=44444444-4444-4444-8444-444444444444', { method: 'DELETE' }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('preserves unrestricted legacy organization access for a non-superadmin', async () => {
    const record = {
      id: '77777777-7777-4777-8777-777777777777',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deletedAt: null,
    }
    mockResolveScope.mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null })
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockDataEngine.deleteOrmEntity.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockResolvedValueOnce({ result: { id: record.id }, logEntry: null })

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=77777777-7777-4777-8777-777777777777', { method: 'DELETE' }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('preserves a superadmin selected-tenant override for lookup and deletion', async () => {
    const selectedTenantId = '223e4567-e89b-12d3-a456-426614174000'
    const overriddenAuth = {
      sub: 'user-1',
      tenantId: selectedTenantId,
      actorTenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: null,
      isSuperAdmin: true,
    }
    const record = {
      id: '88888888-8888-4888-8888-888888888888',
      tenantId: selectedTenantId,
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deletedAt: null,
    }
    mockGetAuthFromCookies.mockResolvedValueOnce(overriddenAuth)
    mockGetAuthFromRequest.mockResolvedValueOnce(overriddenAuth)
    mockResolveScope.mockResolvedValueOnce({
      selectedId: record.organizationId,
      filterIds: [record.organizationId],
      allowedIds: null,
      tenantId: selectedTenantId,
    })
    mockRbac.loadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockDataEngine.deleteOrmEntity.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockResolvedValueOnce({ result: { id: record.id }, logEntry: null })

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=88888888-8888-4888-8888-888888888888', { method: 'DELETE' }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'api_keys.keys.delete',
      expect.objectContaining({ input: { id: record.id } }),
    )
  })

  it('does not enumerate or mutate an API key from another tenant', async () => {
    const record = {
      id: '55555555-5555-4555-8555-555555555555',
      tenantId: '223e4567-e89b-12d3-a456-426614174000',
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deletedAt: null,
    }
    mockEm.findOne.mockResolvedValueOnce(record)
    mockFindOneWithDecryption.mockResolvedValueOnce(record)
    mockCommandBus.execute.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Not found' }))

    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=55555555-5555-4555-8555-555555555555', { method: 'DELETE' }),
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it('returns not found for an unknown API key without mutation', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Not found' }))
    const response = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=66666666-6666-4666-8666-666666666666', { method: 'DELETE' }),
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it('checks grantable roles against the target organizationId rather than selected or home auth.orgId', async () => {
    const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const auth = {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: orgA,
    }
    mockGetAuthFromCookies.mockResolvedValueOnce(auth)
    mockGetAuthFromRequest.mockResolvedValueOnce(auth)
    mockResolveScope.mockResolvedValueOnce({
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA, orgB],
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) {
        return {
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
          organizationId: orgB,
        }
      }
      if (entity === RoleAcl) {
        return {
          isSuperAdmin: false,
          featuresJson: ['customers.people.view'],
          organizationsJson: [orgA],
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
        }
      }
      return null
    })
    mockRbac.loadAcl.mockImplementation(async (_sub: string, scope: { tenantId: string | null; organizationId: string | null }) => {
      if (scope.organizationId === orgA) {
        return { isSuperAdmin: false, features: ['api_keys.create', 'customers.people.view'], organizations: [orgA, orgB] }
      }
      return { isSuperAdmin: false, features: ['api_keys.create'], organizations: [orgA, orgB] }
    })

    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Cross-org role grant key',
          organizationId: orgB,
          roles: ['manager'],
        }),
      }),
    )

    expect(res.status).toBe(403)
    expect(mockRbac.loadAcl).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ tenantId: '123e4567-e89b-12d3-a456-426614174000', organizationId: orgB }),
    )
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects out-of-scope organization creation before looking up roles or checking role grants', async () => {
    const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const auth = {
      sub: 'user-1',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      orgId: orgA,
    }
    mockGetAuthFromCookies.mockResolvedValueOnce(auth)
    mockGetAuthFromRequest.mockResolvedValueOnce(auth)
    mockResolveScope.mockResolvedValueOnce({
      selectedId: orgB,
      filterIds: [orgB],
      allowedIds: [orgB],
    })

    const res = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Home-org bypass key',
          organizationId: orgA,
          roles: ['manager'],
        }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: 'Organization out of scope' })
    expect(mockEm.find).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects POST with 422 when organization selection was rejected and 403 when rejected by feature scope', async () => {
    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      selectionRejected: true,
    })
    const staleRes = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Stale org key' }),
      }),
    )
    expect(staleRes.status).toBe(422)
    await expect(staleRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(staleRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()

    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      selectionRejected: true,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    const featureRes = await postHandler(
      new Request('http://localhost/api/api_keys/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Feature rejected key' }),
      }),
    )
    expect(featureRes.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects DELETE with 422 when organization selection was rejected and 403 when rejected by feature scope', async () => {
    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      selectionRejected: true,
    })
    const staleRes = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=22222222-2222-4222-8222-222222222222', { method: 'DELETE' }),
    )
    expect(staleRes.status).toBe(422)
    await expect(staleRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(staleRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()

    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      selectionRejected: true,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    const featureRes = await deleteHandler(
      new Request('http://localhost/api/api_keys/keys?id=22222222-2222-4222-8222-222222222222', { method: 'DELETE' }),
    )
    expect(featureRes.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })
})
