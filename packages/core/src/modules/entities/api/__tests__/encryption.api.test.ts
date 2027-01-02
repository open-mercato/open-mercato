/** @jest-environment node */
import { GET, POST, openApi } from '@open-mercato/core/modules/entities/api/encryption'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { EncryptionMapVersionConflictError } from '@open-mercato/core/modules/entities/lib/encryption-maps'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { defaultEncryptionMaps as auditLogMaps } from '@open-mercato/core/modules/audit_logs/encryption'
import { defaultEncryptionMaps as authMaps } from '@open-mercato/core/modules/auth/encryption'

// Deterministic version instants. The optimistic-lock check is a pure ISO-string
// equality compare of two version tokens (see optimistic-lock-command.ts) — it
// never reads the wall clock — so only the relative ordering (older < newer)
// matters, never the absolute calendar value. Anchored to a fixed historical
// instant so these can never read as a near-future "timebomb" date.
const CURRENT_VERSION = new Date('2020-01-02T12:00:00.000Z')
const STALE_VERSION = new Date('2020-01-01T08:00:00.000Z')

const mockMapRepo = {
  find: jest.fn(),
}
const mockEm = {
  getRepository: () => mockMapRepo,
}
const mockUpsertCanonicalEncryptionMap = jest.fn(async (..._args: unknown[]) => ({ id: 'saved-map', updatedAt: CURRENT_VERSION }))

function makeMap(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm-1',
    entityId: 'auth:user',
    tenantId: 't-1',
    organizationId: 'o-1',
    fieldsJson: [],
    isActive: true,
    createdAt: new Date('2020-01-01T00:00:00.000Z'),
    updatedAt: CURRENT_VERSION,
    deletedAt: null,
    ...overrides,
  }
}

const mockEncSvc = {
  invalidateMap: jest.fn(async () => {}),
}
const mockResolveOrganizationScopeForRequest = jest.fn(async () => ({
  tenantId: 't-1',
  selectedId: 'o-1',
  filterIds: ['o-1'],
  allowedIds: ['o-1'],
}))

const mockCommandBus = {
  execute: jest.fn(async (id: string, { input, ctx }: { input: unknown; ctx: never }) => ({
    result: await commandRegistry.get(id)!.execute(input, ctx),
    logEntry: null,
  })),
}

let mockGuardService: any = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (k: string) => {
      if (k === 'em') return mockEm
      if (k === 'tenantEncryptionService') return mockEncSvc
      if (k === 'commandBus') return mockCommandBus
      if (k === 'crudMutationGuardService') {
        if (!mockGuardService) throw new Error('not registered')
        return mockGuardService
      }
      return null
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => ({ sub: 'u-1', tenantId: 't-1', orgId: 'o-1', roles: ['admin'] }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/core/modules/entities/lib/encryption-maps', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/entities/lib/encryption-maps')
  return {
    ...actual,
    upsertCanonicalEncryptionMap: (...args: unknown[]) => mockUpsertCanonicalEncryptionMap(...args),
  }
})

describe('entities/encryption API', () => {
  beforeAll(() => {
    registerModules([
      { id: 'auth', defaultEncryptionMaps: authMaps },
      { id: 'audit_logs', defaultEncryptionMaps: auditLogMaps },
    ])
  })

  afterAll(() => registerModules([]))

  beforeEach(() => {
    jest.clearAllMocks()
    mockGuardService = null
    delete process.env.OM_OPTIMISTIC_LOCK
  })

  it('returns empty map when none exists', async () => {
    mockMapRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const res = await GET(new Request('http://x/api/entities/encryption?entityId=auth:user'))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toMatchObject({ entityId: 'auth:user', fields: [], updatedAt: null })
  })

  it('returns the map version token from the read path', async () => {
    const updatedAt = CURRENT_VERSION
    mockMapRepo.find.mockResolvedValueOnce([makeMap({
      fieldsJson: [{ field: 'email', hashField: 'email_hash' }],
      updatedAt,
    })])
    const res = await GET(new Request('http://x/api/entities/encryption?entityId=auth:user'))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.updatedAt).toBe(updatedAt.toISOString())
  })

  it('returns the deterministic active-field union when legacy duplicates exist', async () => {
    mockMapRepo.find.mockResolvedValueOnce([
      makeMap({
        id: 'newer',
        createdAt: new Date('2020-01-02T00:00:00.000Z'),
        updatedAt: new Date('2020-01-03T00:00:00.000Z'),
        fieldsJson: [{ field: 'phone' }, { field: 'email', hashField: 'email_hash' }],
      }),
      makeMap({
        id: 'oldest',
        createdAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: CURRENT_VERSION,
        fieldsJson: [{ field: 'email' }, { field: 'display_name' }],
      }),
    ])

    const res = await GET(new Request('http://x/api/entities/encryption?entityId=auth:user'))

    await expect(res.json()).resolves.toMatchObject({
      fields: [
        { field: 'email', hashField: 'email_hash' },
        { field: 'display_name', hashField: null },
        { field: 'phone', hashField: null },
      ],
      isActive: true,
      updatedAt: CURRENT_VERSION.toISOString(),
    })
  })

  it('reads the map from the request-selected organization', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't-1',
      selectedId: 'o-2',
      filterIds: ['o-2'],
      allowedIds: ['o-1', 'o-2'],
    })
    mockMapRepo.find.mockResolvedValueOnce([makeMap({
      id: 'm-2',
      entityId: 'example:todo',
      organizationId: 'o-2',
      fieldsJson: [{ field: 'notes' }],
    })])
    const request = new Request('http://x/api/entities/encryption?entityId=example:todo', {
      headers: { cookie: 'om_selected_org=o-2' },
    })

    const res = await GET(request)

    expect(res.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(mockMapRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'example:todo',
        tenantId: 't-1',
        organizationId: 'o-2',
      }),
      expect.objectContaining({ orderBy: { createdAt: 'asc', id: 'asc' } }),
    )
    await expect(res.json()).resolves.toMatchObject({ organizationId: 'o-2', fields: [{ field: 'notes' }] })
  })

  it('lists the hash column each field may use', async () => {
    mockMapRepo.find.mockResolvedValue([])
    const res = await GET(new Request('http://x/api/entities/encryption?entityId=auth:user'))
    await expect(res.json()).resolves.toMatchObject({ hashFields: [{ field: 'email', hashField: 'email_hash' }] })
  })

  it.each(auditLogMaps.map((map) => map.entityId))('refuses to change the encryption settings of %s', async (entityId) => {
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify({ entityId, fields: [{ field: 'id' }] }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'encryption_settings_locked', error: expect.any(String) })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
    expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
  })

  it('refuses a hash field the module does not declare for the field', async () => {
    mockMapRepo.find.mockResolvedValue([])
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify({ entityId: 'auth:user', fields: [{ field: 'email', hashField: 'name' }] }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'encryption_hash_field_not_allowed', fields: ['email'] })
    expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
  })

  it('creates map on POST and invalidates cache', async () => {
    mockMapRepo.find.mockResolvedValue([])
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: 'email_hash' }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(200)
    expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, {
      entityId: 'auth:user',
      tenantId: 't-1',
      organizationId: 'o-1',
      fields: payload.fields,
      isActive: true,
      expectedUpdatedAt: null,
    })
    expect(mockEncSvc.invalidateMap).toHaveBeenCalledWith('auth:user', 't-1', 'o-1')
  })

  it('still reports success and runs after-success hooks when post-commit invalidation fails', async () => {
    mockGuardService = {
      validateMutation: jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: true })),
      afterMutationSuccess: jest.fn(async () => {}),
    }
    mockMapRepo.find.mockResolvedValue([])
    mockEncSvc.invalidateMap.mockRejectedValueOnce(new Error('redis://cache-user:secret@internal-cache'))
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: 'email_hash' }] }

    const response = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    }))

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json).toEqual({ ok: true, updatedAt: CURRENT_VERSION.toISOString() })
    expect(JSON.stringify(json)).not.toContain('cache-user')
    expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalled()
    expect(mockGuardService.afterMutationSuccess).toHaveBeenCalled()
  })

  it('no longer documents an invalidation failure response in OpenAPI', () => {
    expect(openApi.methods.POST?.responses?.find((entry) => entry.status === 503)).toBeUndefined()
  })

  it('creates and invalidates the map in the request-selected organization', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't-1',
      selectedId: 'o-2',
      filterIds: ['o-2'],
      allowedIds: ['o-1', 'o-2'],
    })
    mockMapRepo.find.mockResolvedValue([])
    const payload = { entityId: 'example:todo', fields: [{ field: 'notes' }] }
    const request = new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=o-2',
      },
    })

    const res = await POST(request)

    expect(res.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(mockMapRepo.find).toHaveBeenCalledWith(expect.objectContaining({
      entityId: 'example:todo',
      tenantId: 't-1',
      organizationId: 'o-2',
    }), expect.anything())
    expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
      entityId: 'example:todo',
      tenantId: 't-1',
      organizationId: 'o-2',
    }))
    expect(mockEncSvc.invalidateMap).toHaveBeenCalledWith('example:todo', 't-1', 'o-2')
  })

  it('rejects a write when the explicitly selected organization is unavailable', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't-1',
      selectedId: 'o-1',
      filterIds: ['o-1'],
      allowedIds: ['o-1'],
      selectionRejected: true,
    })
    const payload = { entityId: 'example:todo', fields: [{ field: 'notes' }] }

    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=unavailable-org',
      },
    }))

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockMapRepo.find).not.toHaveBeenCalled()
    expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
    expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
  })

  describe('explicitly empty organization scope', () => {
    const emptyScopes: Array<[string, Record<string, unknown>]> = [
      ['allowedIds: []', { tenantId: 't-1', selectedId: null, filterIds: null, allowedIds: [] }],
      ['filterIds: []', { tenantId: 't-1', selectedId: null, filterIds: [], allowedIds: null }],
    ]

    it.each(emptyScopes)('rejects the read with 403 before the map repository is reached (%s)', async (_label, scope) => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope as never)

      const res = await GET(new Request('http://x/api/entities/encryption?entityId=auth:user'))

      expect(res.status).toBe(403)
      expect(mockMapRepo.find).not.toHaveBeenCalled()
    })

    it.each(emptyScopes)('rejects the write with 403 before anything is persisted (%s)', async (_label, scope) => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope as never)
      const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }

      const res = await POST(new Request('http://x/api/entities/encryption', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBe(403)
      expect(mockMapRepo.find).not.toHaveBeenCalled()
      expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
      expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
    })

    it('keeps the unrestricted all-organizations read on the tenant-global map', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: 't-1',
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      } as never)
      mockMapRepo.find.mockResolvedValue([])

      const res = await GET(new Request('http://x/api/entities/encryption?entityId=auth:user'))

      expect(res.status).toBe(200)
      expect(mockMapRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 't-1', organizationId: null }),
        expect.anything(),
      )
    })
  })

  describe('tenant-wide map write authorization', () => {
    const restrictedScopesWithoutSelection: Array<[string, Record<string, unknown>]> = [
      ['visibility list without the home organization', { tenantId: 't-1', selectedId: null, filterIds: ['o-1', 'o-2'], allowedIds: ['o-1', 'o-2'] }],
      ['feature granted only in some organizations', { tenantId: 't-1', selectedId: null, filterIds: ['o-1'], allowedIds: ['o-1'] }],
    ]

    it.each(restrictedScopesWithoutSelection)(
      'rejects an organization-restricted caller with no selected organization before anything is written (%s)',
      async (_label, scope) => {
        mockGuardService = {
          validateMutation: jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: true })),
          afterMutationSuccess: jest.fn(async () => {}),
        }
        mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope as never)
        const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }

        const res = await POST(new Request('http://x/api/entities/encryption', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
        }))

        expect(res.status).toBe(400)
        await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
        expect(mockMapRepo.find).not.toHaveBeenCalled()
        expect(mockGuardService.validateMutation).not.toHaveBeenCalled()
        expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
        expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
      },
    )

    it('lets an unrestricted caller with all organizations selected write the tenant-wide map', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: 't-1',
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      } as never)
      mockMapRepo.find.mockResolvedValue([])
      const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: 'email_hash' }] }

      const res = await POST(new Request('http://x/api/entities/encryption', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      }))

      expect(res.status).toBe(200)
      expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
        entityId: 'auth:user',
        tenantId: 't-1',
        organizationId: null,
      }))
      expect(mockEncSvc.invalidateMap).toHaveBeenCalledWith('auth:user', 't-1', null)
    })

    it('documents both 400 responses in OpenAPI: invalid payload and organization required', async () => {
      const response = openApi.methods.POST?.responses?.find((entry) => entry.status === 400)
      const invalidPayload = await POST(new Request('http://x/api/entities/encryption', {
        method: 'POST',
        body: JSON.stringify({ fields: [] }),
        headers: { 'content-type': 'application/json' },
      }))

      expect(invalidPayload.status).toBe(400)
      expect(response?.schema?.safeParse(await invalidPayload.json()).success).toBe(true)
      expect(response?.schema?.safeParse({
        error: 'Select an organization to access this resource',
        code: 'organization_scope_required',
      }).success).toBe(true)
    })
  })

  it('documents the unavailable selected-organization response in OpenAPI', () => {
    const response = openApi.methods.POST?.responses?.find((entry) => entry.status === 422)

    expect(response?.description).toBe('Selected organization is unavailable')
    expect(response?.schema?.safeParse({
      error: 'Selected organization is unavailable',
      code: 'organization_selection_invalid',
    }).success).toBe(true)
    expect(response?.schema?.safeParse({
      error: 'Selected organization is unavailable',
      code: 'unexpected_code',
    }).success).toBe(false)
  })

  it('rejects a stale write to an existing map with a 409 conflict', async () => {
    const current = CURRENT_VERSION
    mockMapRepo.find.mockResolvedValue([makeMap({ updatedAt: current })])
    const stale = STALE_VERSION.toISOString()
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: stale,
      },
    }))
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json).toMatchObject({
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: current.toISOString(),
      expectedUpdatedAt: stale,
    })
    // Stale write must not persist.
    expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
    expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
  })

  it.each(['all', 'entities.encryption_map', 'entities.encryption.map'])(
    'writes conditionally when the map version matches with OM_OPTIMISTIC_LOCK=%s',
    async (envValue) => {
      process.env.OM_OPTIMISTIC_LOCK = envValue
      const current = CURRENT_VERSION
      const existing = makeMap({ updatedAt: current })
      mockMapRepo.find.mockResolvedValue([existing])
      const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
      const res = await POST(new Request('http://x/api/entities/encryption', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          'content-type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: current.toISOString(),
        },
      }))
      expect(res.status).toBe(200)
      expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
        fields: payload.fields,
        expectedUpdatedAt: current,
      }))
    },
  )

  it('writes unconditionally when the client sends no expected version', async () => {
    mockMapRepo.find.mockResolvedValue([makeMap({ updatedAt: CURRENT_VERSION })])
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(200)
    expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
      expectedUpdatedAt: null,
    }))
  })

  it('writes unconditionally when optimistic locking is disabled', async () => {
    process.env.OM_OPTIMISTIC_LOCK = 'off'
    mockMapRepo.find.mockResolvedValue([makeMap({ updatedAt: CURRENT_VERSION })])
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: STALE_VERSION.toISOString(),
      },
    }))
    expect(res.status).toBe(200)
    expect(mockUpsertCanonicalEncryptionMap).toHaveBeenCalledWith(mockEm, expect.objectContaining({
      expectedUpdatedAt: null,
    }))
  })

  it('returns the structured 409 when a concurrent save wins between the version read and the write', async () => {
    mockGuardService = {
      validateMutation: jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: true })),
      afterMutationSuccess: jest.fn(async () => {}),
    }
    const concurrentVersion = new Date('2020-01-03T09:30:00.000Z')
    mockMapRepo.find.mockResolvedValue([makeMap({ updatedAt: CURRENT_VERSION })])
    mockUpsertCanonicalEncryptionMap.mockRejectedValueOnce(
      new EncryptionMapVersionConflictError(CURRENT_VERSION, concurrentVersion),
    )
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: CURRENT_VERSION.toISOString(),
      },
    }))

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({
      error: expect.any(String),
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: concurrentVersion.toISOString(),
      expectedUpdatedAt: CURRENT_VERSION.toISOString(),
    })
    expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
    expect(mockGuardService.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('blocks the write when the mutation guard rejects it', async () => {
    mockGuardService = {
      validateMutation: jest.fn(async () => ({ ok: false, status: 403, body: { error: 'blocked' } })),
      afterMutationSuccess: jest.fn(async () => {}),
    }
    mockMapRepo.find.mockResolvedValue([])
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json).toMatchObject({ error: 'blocked' })
    expect(mockGuardService.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: 'entities.encryption_map',
        operation: 'create',
        userId: 'u-1',
      }),
    )
    // Guard-blocked write must not persist.
    expect(mockUpsertCanonicalEncryptionMap).not.toHaveBeenCalled()
    expect(mockEncSvc.invalidateMap).not.toHaveBeenCalled()
  })

  it('runs the mutation-guard after-success hook on a successful write', async () => {
    mockGuardService = {
      validateMutation: jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: true, metadata: { trace: 'x' } })),
      afterMutationSuccess: jest.fn(async () => {}),
    }
    mockMapRepo.find.mockResolvedValue([])
    const payload = { entityId: 'auth:user', fields: [{ field: 'email', hashField: null }] }
    const res = await POST(new Request('http://x/api/entities/encryption', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(200)
    expect(mockGuardService.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: 'entities.encryption_map',
        operation: 'create',
        metadata: { trace: 'x' },
      }),
    )
  })
})
