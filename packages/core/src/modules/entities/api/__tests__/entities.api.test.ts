/** @jest-environment node */
import { DELETE, GET, POST } from '../entities'
import { LockMode } from '@mikro-orm/core'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockEm = {
  begin: jest.fn(async () => undefined),
  commit: jest.fn(async () => undefined),
  rollback: jest.fn(async () => undefined),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(async () => undefined),
}

const mockRbac = {
  loadAcl: jest.fn(),
  userHasAllFeatures: jest.fn(async () => true),
}

const mockModuleConfigService = { getValue: jest.fn() }

// Swappable enterprise command-guard service so a test can assert the async seam
// (`enforceCommandOptimisticLockWithGuards`) resolves and awaits it from the
// request container. Null (the default) exercises the OSS-only floor path.
let mockCommandGuardService: { enforce: jest.Mock } | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'rbacService') return mockRbac
      if (key === 'moduleConfigService') return mockModuleConfigService
      if (key === 'commandOptimisticLockGuardService') return mockCommandGuardService
      return null
    },
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'] }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({
    sub: 'user-1',
    tenantId: 'tenant-1',
    orgId: 'org-1',
    isSuperAdmin: false,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({
    customers: { customer_person: 'customers:customer_person' },
  }),
}))

jest.mock('@open-mercato/shared/lib/entities/system-entities', () => ({
  isSystemEntitySelectable: (id: string) => id === 'customers:customer_person',
}))

jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  SYSTEM_ENTITY_RECORDS_BLOCKED_CODE: 'system_entity_records_blocked',
  isOrmBackedSystemEntityId: () => false,
}))

describe('GET /api/entities/entities — overlay merge', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // second em.find (for field definitions) returns empty
    mockEm.find.mockResolvedValue([])
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['*'], organizations: null })
  })

  it('does not enumerate entity metadata for an authenticated caller without view grants', async () => {
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: null })

    const response = await GET(new Request('http://x/api/entities/entities'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [] })
  })

  it('preserves source: code for a generated entity that has a CustomEntity overlay', async () => {
    // First em.find returns a CustomEntity overlay for the code-sourced entity
    mockEm.find.mockResolvedValueOnce([
      {
        entityId: 'customers:customer_person',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        label: 'Custom Label',
        description: 'Overridden description',
        defaultEditor: 'markdown',
        showInSidebar: false,
        isActive: true,
      },
    ])

    const response = await GET(new Request('http://x/api/entities/entities'))
    expect(response.status).toBe(200)

    const json = await response.json()
    const item = json.items.find((i: { entityId: string }) => i.entityId === 'customers:customer_person')
    expect(item).toBeDefined()
    expect(item.source).toBe('code')
    expect(item.label).toBe('Custom Label')
    expect(item.description).toBe('Overridden description')
    expect(item.defaultEditor).toBe('markdown')
  })

  it('reports source: code for a generated entity with no overlay', async () => {
    mockEm.find.mockResolvedValueOnce([])

    const response = await GET(new Request('http://x/api/entities/entities'))
    expect(response.status).toBe(200)

    const json = await response.json()
    const item = json.items.find((i: { entityId: string }) => i.entityId === 'customers:customer_person')
    expect(item).toBeDefined()
    expect(item.source).toBe('code')
  })

  it('returns updatedAt (ISO string) for a custom entity so the form can derive the lock header', async () => {
    const updatedAt = new Date('2026-06-16T08:00:00.000Z')
    mockEm.find.mockResolvedValueOnce([
      {
        entityId: 'customers:customer_person',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        label: 'Custom Label',
        description: 'desc',
        isActive: true,
        updatedAt,
      },
    ])

    const response = await GET(new Request('http://x/api/entities/entities'))
    expect(response.status).toBe(200)

    const json = await response.json()
    const item = json.items.find((i: { entityId: string }) => i.entityId === 'customers:customer_person')
    expect(item).toBeDefined()
    expect(item.updatedAt).toBe('2026-06-16T08:00:00.000Z')
  })
})

describe('access restriction of a custom entity', () => {
  const entityId = 'user:vendors'
  const manageFeature = 'entities.records.user:vendors.manage'

  function makeEntity(overrides: Record<string, unknown> = {}) {
    return {
      id: 'ent-1',
      entityId,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      label: 'Vendors',
      isActive: true,
      accessRestricted: true,
      deletedAt: null,
      updatedAt: new Date('2026-06-16T08:00:00.000Z'),
      ...overrides,
    }
  }

  function send(handler: (req: Request) => Promise<Response>, payload: Record<string, unknown>) {
    return handler(new Request('http://x/api/entities/entities', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entityId, label: 'Vendors', ...payload }),
    }))
  }

  const lowering: Array<[string, (req: Request) => Promise<Response>, Record<string, unknown>, Record<string, unknown>]> = [
    ['removing the restriction', POST, { accessRestricted: false }, {}],
    ['deactivating the definition', POST, { isActive: false }, {}],
    ['registering a deleted definition again without the restriction', POST, { accessRestricted: false }, { isActive: false, deletedAt: new Date() }],
    ['deleting the definition', DELETE, {}, {}],
  ]

  beforeEach(() => {
    jest.clearAllMocks()
    mockCommandGuardService = null
  })

  it.each(lowering)('requires the manage permission of the entity for %s', async (_label, handler, payload, stored) => {
    const entity = makeEntity(stored)
    const before = { ...entity }
    mockEm.findOne.mockResolvedValue(entity)
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

    const response = await send(handler, payload)

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({
      code: 'entity_restriction_manage_required',
      requiredFeatures: [manageFeature],
    })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', [manageFeature], {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(entity).toEqual(before)
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
  })

  it.each(lowering)('allows a holder of that permission: %s', async (_label, handler, payload, stored) => {
    mockEm.findOne.mockResolvedValue(makeEntity(stored))

    expect((await send(handler, payload)).status).toBe(200)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it.each(lowering)('decides on the locked row in the transaction that writes it: %s', async (_label, handler, payload, stored) => {
    const entity = makeEntity(stored)
    mockEm.findOne.mockResolvedValue(entity)
    let restrictedAtCommit: unknown[] = []
    mockEm.commit.mockImplementationOnce(async () => {
      restrictedAtCommit = [entity.accessRestricted, entity.isActive]
      return undefined
    })

    expect((await send(handler, payload)).status).toBe(200)

    expect(mockEm.findOne).toHaveBeenCalledTimes(1)
    expect(mockEm.findOne.mock.calls[0][2]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    const order = [mockEm.begin, mockEm.findOne, mockRbac.userHasAllFeatures, mockEm.flush, mockEm.commit]
      .map((step) => step.mock.invocationCallOrder[0])
    expect(order).toEqual([...order].sort((first, second) => first - second))
    expect(restrictedAtCommit).not.toEqual([true, true])
    expect(mockEm.rollback).not.toHaveBeenCalled()
  })

  it('uses the restriction that the locked row has, not one read before the lock', async () => {
    let locked = false
    mockEm.begin.mockImplementationOnce(async () => {
      locked = true
      return undefined
    })
    mockEm.findOne.mockImplementation(async () => makeEntity({ accessRestricted: locked }))
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

    expect((await send(POST, { accessRestricted: false })).status).toBe(403)
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('rolls back when the save fails', async () => {
    mockEm.findOne.mockResolvedValue(makeEntity())
    mockEm.flush.mockRejectedValueOnce(new Error('write failed'))

    await expect(send(POST, {})).rejects.toThrow('write failed')
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
  })

  it.each([
    ['restricting an open entity', { accessRestricted: true }, { accessRestricted: false }, true],
    ['saving a restricted entity without the flag', {}, {}, true],
    ['saving an open entity', { accessRestricted: false }, { accessRestricted: false }, false],
  ] as const)('needs no extra permission for %s', async (_label, payload, stored, restricted) => {
    const entity = makeEntity(stored)
    mockEm.findOne.mockResolvedValue(entity)

    expect((await send(POST, payload)).status).toBe(200)
    expect(entity.accessRestricted).toBe(restricted)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('makes a definition that is registered again effective, with its stored restriction', async () => {
    const entity = makeEntity({ isActive: false, deletedAt: new Date() })
    mockEm.findOne.mockResolvedValue(entity)

    expect((await send(POST, {})).status).toBe(200)
    expect(entity).toMatchObject({ isActive: true, deletedAt: null, accessRestricted: true })
  })
})

describe('POST /api/entities/entities — optimistic locking', () => {
  const entityId = 'example:calendar_entity'
  const currentUpdatedAt = new Date('2026-06-16T08:00:00.000Z')

  function buildRequest(expectedHeader?: string, payload: Record<string, unknown> = {}): Request {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (expectedHeader) headers[OPTIMISTIC_LOCK_HEADER_NAME] = expectedHeader
    return new Request('http://x/api/entities/entities', {
      method: 'POST',
      headers,
      body: JSON.stringify({ entityId, label: 'Updated label', description: 'Version B', ...payload }),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
    mockCommandGuardService = null
    mockModuleConfigService.getValue.mockResolvedValue(true)
    mockEm.findOne.mockResolvedValue({
      id: 'ent-1',
      entityId,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      label: 'Old label',
      description: 'Version A',
      isActive: true,
      updatedAt: currentUpdatedAt,
    })
  })

  it.each([true, false])('preserves an existing restriction of %s when metadata omits the field', async (accessRestricted) => {
    const entity = { id: 'ent-1', entityId, updatedAt: currentUpdatedAt, accessRestricted }
    mockEm.findOne.mockResolvedValue(entity)

    expect((await POST(buildRequest())).status).toBe(200)
    expect(entity.accessRestricted).toBe(accessRestricted)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it.each([
    [{}, true],
    [{ accessRestricted: false }, false],
    [{ accessRestricted: true }, true],
  ] as const)('preserves tenant defaults and explicit restrictions on create %#', async (payload, expected) => {
    mockEm.findOne.mockResolvedValue(null)
    mockEm.create.mockImplementation((_entity, values: Record<string, unknown>) => ({ id: 'ent-new', ...values }))

    expect((await POST(buildRequest(undefined, payload))).status).toBe(200)
    expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ accessRestricted: expected }))
    if (!('accessRestricted' in payload)) {
      expect(mockModuleConfigService.getValue).toHaveBeenCalledWith('entities', 'newEntitiesRestrictedByDefault', {
        defaultValue: false,
        scope: { tenantId: 'tenant-1' },
      })
    }
  })

  it.each([
    [{ label: 'Guarded' }, true],
    [{ accessRestricted: false }, false],
    [{ accessRestricted: true }, true],
  ] as const)('preserves omitted and explicit restrictions in transformed input %#', async (modifiedPayload, expected) => {
    const entity = { id: 'ent-1', entityId, updatedAt: currentUpdatedAt, accessRestricted: true }
    mockEm.findOne.mockResolvedValue(entity)
    const validate = jest.fn().mockResolvedValue({ ok: true, modifiedPayload })
    registerMutationGuards([{
      moduleId: 'example',
      guards: [{ id: 'example.entity', targetEntity: 'entities.entity', operations: ['update'], validate }],
    }])
    try {
      expect((await POST(buildRequest())).status).toBe(200)
      expect(validate.mock.calls[0]?.[0].mutationPayload).not.toHaveProperty('accessRestricted')
      expect(entity.accessRestricted).toBe(expected)
    } finally {
      registerMutationGuards([])
    }
  })

  it('returns 409 with the conflict code when a stale lock header is sent (OSS floor)', async () => {
    const response = await POST(buildRequest('2026-06-16T07:00:00.000Z'))
    expect(response.status).toBe(409)
    const json = await response.json()
    expect(json.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)
    // Stale save must not persist the overwrite
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('saves when the lock header matches the current version', async () => {
    const response = await POST(buildRequest('2026-06-16T08:00:00.000Z'))
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.ok).toBe(true)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('saves when no lock header is present (strictly additive — legacy clients)', async () => {
    const response = await POST(buildRequest())
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.ok).toBe(true)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('awaits the enterprise command-guard service before persisting (async seam)', async () => {
    mockCommandGuardService = { enforce: jest.fn(async () => undefined) }
    const response = await POST(buildRequest('2026-06-16T08:00:00.000Z'))
    expect(response.status).toBe(200)
    expect(mockCommandGuardService.enforce).toHaveBeenCalledTimes(1)
    expect(mockCommandGuardService.enforce).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'entities.entity', resourceId: 'ent-1', current: currentUpdatedAt }),
    )
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('a record_lock conflict from the enterprise guard aborts the write with a 409', async () => {
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    mockCommandGuardService = {
      enforce: jest.fn(async () => {
        throw new CrudHttpError(409, { code: 'record_lock_conflict', error: 'locked by another user' })
      }),
    }
    const response = await POST(buildRequest('2026-06-16T08:00:00.000Z'))
    expect(response.status).toBe(409)
    const json = await response.json()
    expect(json.code).toBe('record_lock_conflict')
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('degrades to OSS-only when the enterprise guard throws a non-conflict error (fail-closed)', async () => {
    mockCommandGuardService = {
      enforce: jest.fn(async () => {
        throw new Error('[internal] record_locks guard unavailable')
      }),
    }
    // OSS floor already passed (matching header); the broken enterprise guard must
    // not block the write — it degrades to OSS-only protection, never a hard 500.
    const response = await POST(buildRequest('2026-06-16T08:00:00.000Z'))
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.ok).toBe(true)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('disabled env → no 409 even with a stale lock header (both layers off)', async () => {
    process.env.OM_OPTIMISTIC_LOCK = 'off'
    // A real record_locks guard also short-circuits when the env disables locking,
    // so even a stale header must not block the write when locking is off.
    mockCommandGuardService = { enforce: jest.fn(async () => undefined) }
    const response = await POST(buildRequest('2026-06-16T07:00:00.000Z'))
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.ok).toBe(true)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('preserves existing privacyPolicyJson on partial metadata update without privacyPolicy', async () => {
    const existingPolicy = {
      classification: 'no_personal_data',
      reason: 'Reference records',
    }
    const entity = {
      id: 'ent-1',
      entityId,
      updatedAt: currentUpdatedAt,
      accessRestricted: false,
      privacyPolicyJson: existingPolicy,
    }
    mockEm.findOne.mockResolvedValue(entity)

    const response = await POST(buildRequest('2026-06-16T08:00:00.000Z'))
    expect(response.status).toBe(200)
    expect(entity.privacyPolicyJson).toEqual(existingPolicy)
  })

  it('validates subject_owned privacyPolicy against scoped CustomFieldDef before persisting', async () => {
    const entity = {
      id: 'ent-1',
      entityId,
      updatedAt: currentUpdatedAt,
      accessRestricted: false,
      privacyPolicyJson: null,
    }
    mockEm.findOne.mockResolvedValue(entity)
    // Multi-value relation must be rejected as an ownerFieldKey
    mockEm.find.mockResolvedValueOnce([
      {
        key: 'person_id',
        kind: 'relation',
        isActive: true,
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        configJson: { relatedEntityId: 'customers:customer_entity', multi: true },
        updatedAt: currentUpdatedAt,
      },
    ])

    const rejected = await POST(
      buildRequest('2026-06-16T08:00:00.000Z', {
        privacyPolicy: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
          exportFieldKeys: ['person_id'],
        },
      }),
    )
    expect(rejected.status).toBe(400)
    expect(mockEm.flush).not.toHaveBeenCalled()

    // Valid single-value relation succeeds and persists privacyPolicyJson
    mockEm.find.mockResolvedValueOnce([
      {
        key: 'person_id',
        kind: 'relation',
        isActive: true,
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        updatedAt: currentUpdatedAt,
      },
      {
        key: 'notes',
        kind: 'text',
        isActive: true,
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        configJson: {},
        updatedAt: currentUpdatedAt,
      },
    ])

    const accepted = await POST(
      buildRequest('2026-06-16T08:00:00.000Z', {
        privacyPolicy: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
          exportFieldKeys: ['notes'],
        },
      }),
    )
    expect(accepted.status).toBe(200)
    expect(entity.privacyPolicyJson).toEqual({
      classification: 'subject_owned',
      ownerSubjectKind: 'customers:person',
      ownerFieldKey: 'person_id',
      eraseMode: 'hard_delete',
      exportFieldKeys: ['notes'],
    })
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
  })
})
