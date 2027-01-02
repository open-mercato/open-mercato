jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

const mockCreateApiKey = jest.fn()
const mockDeleteApiKey = jest.fn()
const mockResolveIsSuperAdmin = jest.fn()
const mockAssertActorCanGrantRoles = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  createApiKey: (...args: unknown[]) => mockCreateApiKey(...args),
  deleteApiKey: (...args: unknown[]) => mockDeleteApiKey(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  resolveIsSuperAdmin: (...args: unknown[]) => mockResolveIsSuperAdmin(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanGrantRoles: (...args: unknown[]) => mockAssertActorCanGrantRoles(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createApiKeyCommand, deleteApiKeyCommand } from '../keys'

const tenantId = '11111111-1111-4111-8111-111111111111'
const allowedOrganizationId = '22222222-2222-4222-8222-222222222222'
const foreignOrganizationId = '33333333-3333-4333-8333-333333333333'

function makeContext(allowedIds: string[] | null = [allowedOrganizationId]) {
  const em = {}
  const rbacService = { invalidateUserCache: jest.fn() }
  return {
    em,
    rbacService,
    ctx: {
      auth: { sub: 'user-1', tenantId, orgId: allowedOrganizationId },
      organizationScope: { allowedIds },
      selectedOrganizationId: allowedOrganizationId,
      container: {
        resolve: (token: string) => token === 'em' ? em : token === 'rbacService' ? rbacService : undefined,
      },
    },
  }
}

describe('api_keys.keys.delete', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveIsSuperAdmin.mockResolvedValue(false)
  })

  it('authorizes tenant and organization scope while the API-key parent lock is held', async () => {
    const harness = makeContext()
    mockDeleteApiKey.mockImplementation(async (_em, _id, options) => {
      await options.authorize({
        tenantId,
        organizationId: allowedOrganizationId,
      })
      return true
    })

    await expect(deleteApiKeyCommand.execute(
      { id: 'key-1' },
      harness.ctx as never,
    )).resolves.toEqual({ id: 'key-1' })

    expect(mockDeleteApiKey).toHaveBeenCalledWith(
      harness.em,
      'key-1',
      expect.objectContaining({ rbac: harness.rbacService, authorize: expect.any(Function) }),
    )
  })

  it('checks the submitted version against the locked key and ignores routine last-use writes', async () => {
    const harness = makeContext()
    const createdAt = new Date('2026-01-01T00:00:00Z')
    const updatedAt = new Date('2026-01-02T00:00:00Z')
    const record = { tenantId, organizationId: allowedOrganizationId, createdAt, lastUsedAt: updatedAt }
    const request = new Request('http://localhost/api/api_keys/keys?id=key-1', {
      method: 'DELETE', headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: createdAt.toISOString() },
    })
    mockDeleteApiKey.mockImplementation(async (_em, _id, options) => {
      await options.authorize(record)
      return true
    })
    const execute = () => deleteApiKeyCommand.execute({ id: 'key-1' }, { ...harness.ctx, request } as never)
    await expect(execute()).resolves.toEqual({ id: 'key-1' })
    Object.assign(record, { updatedAt })
    await expect(execute()).rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
  })

  it('fails closed for a key outside the locked actor scope', async () => {
    const harness = makeContext()
    mockDeleteApiKey.mockImplementation(async (_em, _id, options) => {
      await options.authorize({
        tenantId,
        organizationId: foreignOrganizationId,
      })
      return true
    })

    await expect(deleteApiKeyCommand.execute(
      { id: 'key-2' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 404 }))
  })

  it('returns the same not-found response when no live key can be locked', async () => {
    const harness = makeContext(null)
    mockDeleteApiKey.mockResolvedValue(false)

    await expect(deleteApiKeyCommand.execute(
      { id: 'key-3' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 404 }))
  })

  it('fails closed when organizationScope is missing for a non-superadmin', async () => {
    const harness = makeContext()
    ;(harness.ctx as { organizationScope: unknown }).organizationScope = null
    mockDeleteApiKey.mockImplementation(async (_em, _id, options) => {
      await options.authorize({
        tenantId,
        organizationId: allowedOrganizationId,
      })
      return true
    })

    await expect(deleteApiKeyCommand.execute(
      { id: 'key-4' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 404 }))
  })

  it('blocks deletion of home-org and tenant-wide keys when actor only holds delete permission in another org', async () => {
    const harness = makeContext([foreignOrganizationId])
    mockDeleteApiKey.mockImplementation(async (_em, _id, options) => {
      await options.authorize({
        tenantId,
        organizationId: allowedOrganizationId,
      })
      return true
    })
    await expect(deleteApiKeyCommand.execute(
      { id: 'key-home' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 404 }))

    mockDeleteApiKey.mockImplementation(async (_em, _id, options) => {
      await options.authorize({
        tenantId,
        organizationId: null,
      })
      return true
    })
    await expect(deleteApiKeyCommand.execute(
      { id: 'key-tenant-wide' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 404 }))
  })

  it('rejects delete with 422 on selectionRejected and 403 on feature-scope rejection', async () => {
    const harness = makeContext([allowedOrganizationId])
    ;(harness.ctx.organizationScope as { selectionRejected?: boolean }).selectionRejected = true

    await expect(deleteApiKeyCommand.execute(
      { id: 'key-5' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 422 }))
    expect(mockDeleteApiKey).not.toHaveBeenCalled()

    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    await expect(deleteApiKeyCommand.execute(
      { id: 'key-5' },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 403 }))
    expect(mockDeleteApiKey).not.toHaveBeenCalled()
  })
})

describe('api_keys.keys.create', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveIsSuperAdmin.mockResolvedValue(false)
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockAssertActorCanGrantRoles.mockResolvedValue(undefined)
  })

  it('passes target input.organizationId to assertActorCanGrantRoles instead of raw ctx.auth.orgId', async () => {
    const harness = makeContext([allowedOrganizationId, foreignOrganizationId])
    const roleId = '44444444-4444-4444-8444-444444444444'
    mockFindWithDecryption.mockResolvedValueOnce([{ id: roleId, name: 'ScopedRole', tenantId }])
    mockCreateApiKey.mockImplementation(async (_em, data, options) => {
      await options.authorizeRoles([roleId])
      return {
        record: {
          id: 'key-created',
          name: data.name,
          keyPrefix: 'omk_12345678',
          tenantId: data.tenantId,
          organizationId: data.organizationId,
        },
        secret: 'omk_12345678.secret',
      }
    })

    await createApiKeyCommand.execute(
      {
        name: 'Org B key',
        tenantId,
        organizationId: foreignOrganizationId,
        roleIds: [roleId],
      },
      harness.ctx as never,
    )

    expect(mockAssertActorCanGrantRoles).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: 'user-1',
      tenantId,
      organizationId: foreignOrganizationId,
    }))
  })

  it('fails closed with 403 when organizationScope is missing or target organization is outside allowedIds', async () => {
    const harness = makeContext([foreignOrganizationId])
    await expect(createApiKeyCommand.execute(
      {
        name: 'Out of scope',
        tenantId,
        organizationId: allowedOrganizationId,
        roleIds: [],
      },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 403 }))
    expect(mockCreateApiKey).not.toHaveBeenCalled()

    ;(harness.ctx as { organizationScope: unknown }).organizationScope = null
    await expect(createApiKeyCommand.execute(
      {
        name: 'Missing scope',
        tenantId,
        organizationId: allowedOrganizationId,
        roleIds: [],
      },
      harness.ctx as never,
    )).rejects.toEqual(expect.objectContaining<Partial<CrudHttpError>>({ status: 403 }))
    expect(mockCreateApiKey).not.toHaveBeenCalled()
  })

  it('preserves superadmin and unrestricted tenant-wide creation in createApiKeyCommand', async () => {
    const superadminHarness = makeContext([])
    mockResolveIsSuperAdmin.mockResolvedValueOnce(true)
    mockCreateApiKey.mockResolvedValueOnce({
      record: {
        id: 'key-sa',
        name: 'Superadmin tenant-wide',
        keyPrefix: 'omk_sa123456',
        tenantId,
        organizationId: null,
      },
      secret: 'omk_sa123456.secret',
    })

    await expect(createApiKeyCommand.execute(
      {
        name: 'Superadmin tenant-wide',
        tenantId,
        organizationId: null,
        roleIds: [],
      },
      superadminHarness.ctx as never,
    )).resolves.toMatchObject({ id: 'key-sa', organizationId: null })

    const unrestrictedHarness = makeContext(null)
    mockCreateApiKey.mockResolvedValueOnce({
      record: {
        id: 'key-tw',
        name: 'Unrestricted tenant-wide',
        keyPrefix: 'omk_tw123456',
        tenantId,
        organizationId: null,
      },
      secret: 'omk_tw123456.secret',
    })

    await expect(createApiKeyCommand.execute(
      {
        name: 'Unrestricted tenant-wide',
        tenantId,
        organizationId: null,
        roleIds: [],
      },
      unrestrictedHarness.ctx as never,
    )).resolves.toMatchObject({ id: 'key-tw', organizationId: null })
  })
})
