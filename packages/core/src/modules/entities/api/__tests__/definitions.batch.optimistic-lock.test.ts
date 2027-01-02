/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import { POST } from '../definitions.batch'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * Optimistic locking for the entity definition edit form (issue #3152).
 *
 * The batch endpoint upserts a whole definition set, so two tabs saving the same
 * entity used to silently overwrite each other. It now compares the client-sent
 * expected schema version against the current aggregate version and returns the
 * shared structured 409 on mismatch — while staying strictly additive for
 * callers that do not send the header.
 */

const invalidateDefinitionsCacheMock = jest.fn()
const resolveVersionMock = jest.fn(async () => '2026-06-01T00:00:00.000Z')
const homeScope: OrganizationScope = {
  tenantId: 'tenant-1',
  selectedId: 'org-1',
  allowedIds: ['org-1'],
  filterIds: ['org-1'],
}
const selectedScope = { tenantId: 'tenant-1', organizationId: 'org-2' }
const approvedSelection: OrganizationScope = {
  tenantId: selectedScope.tenantId,
  selectedId: selectedScope.organizationId,
  allowedIds: [selectedScope.organizationId],
  filterIds: [selectedScope.organizationId],
}
const mockResolveOrganizationScope = jest.fn(async () => homeScope)
const mockGetGrantedFeatures = jest.fn(async () => ['entities.definitions.manage'])
const mockUserHasAllFeatures = jest.fn(async () => true)

type Where = Record<string, unknown>

const mockEm = {
  begin: jest.fn(async () => {}),
  commit: jest.fn(async () => {}),
  rollback: jest.fn(async () => {}),
  find: jest.fn(async (_entity: unknown, _where: Where) => [] as unknown[]),
  findOne: jest.fn(async (_entity: unknown, _where: Where, _options?: unknown): Promise<Where | null> => null),
  create: jest.fn((_entity: unknown, data: Where) => ({ ...data })),
  persist: jest.fn(),
  flush: jest.fn(async () => {}),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'cache') throw new Error('no cache')
      if (key === 'rbacService') return { getGrantedFeatures: mockGetGrantedFeatures, userHasAllFeatures: mockUserHasAllFeatures }
      return null
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({
    sub: 'user-1',
    tenantId: 'tenant-1',
    orgId: 'org-1',
    roles: ['admin'],
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockResolveOrganizationScope(),
}))

jest.mock('@open-mercato/core/modules/entities/data/entities', () => ({
  CustomEntity: 'CustomEntity',
  CustomFieldDef: 'CustomFieldDef',
  CustomFieldEntityConfig: 'CustomFieldEntityConfig',
}))

jest.mock('../definitions.cache', () => ({
  invalidateDefinitionsCache: (...args: unknown[]) => invalidateDefinitionsCacheMock(...args),
}))

jest.mock('../../lib/definitions-version', () => ({
  resolveEntityDefinitionsVersion: (...args: unknown[]) => resolveVersionMock(...args),
}))

const makeRequest = (body: unknown, headers?: Record<string, string>) =>
  new Request('http://x/api/entities/definitions/batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
    body: JSON.stringify(body),
  })

const body = { entityId: 'test:entity', definitions: [{ key: 'alpha', kind: 'text' }] }

describe('entities/definitions.batch POST optimistic locking (issue #3152)', () => {
  let previousEnv: string | undefined

  beforeAll(() => {
    previousEnv = process.env.OM_OPTIMISTIC_LOCK
    process.env.OM_OPTIMISTIC_LOCK = 'all'
  })

  afterAll(() => {
    if (previousEnv === undefined) delete process.env.OM_OPTIMISTIC_LOCK
    else process.env.OM_OPTIMISTIC_LOCK = previousEnv
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.find.mockResolvedValue([] as unknown[])
    mockResolveOrganizationScope.mockResolvedValue(homeScope)
    resolveVersionMock.mockResolvedValue('2026-06-01T00:00:00.000Z')
  })

  it.each([
    [false, 403],
    [true, 200],
  ])('requires the manage permission of a restricted entity to remove its restriction (granted: %s)', async (granted, status) => {
    const entity = { id: 'ent-1', entityId: 'test:entity', ...selectedScope, isActive: true, accessRestricted: true, updatedAt: new Date() }
    mockEm.findOne.mockResolvedValueOnce(entity)
    mockUserHasAllFeatures.mockResolvedValueOnce(granted)

    const response = await POST(makeRequest({ ...body, entityMetadata: { label: 'Entity', accessRestricted: false } }))

    expect(response.status).toBe(status)
    expect(entity.accessRestricted).toBe(!granted)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['entities.records.test:entity.manage'], selectedScope)
    expect(granted ? mockEm.commit : mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(granted ? mockEm.rollback : mockEm.commit).not.toHaveBeenCalled()
  })

  it('rejects a stale save with a structured 409 before persisting any changes', async () => {
    // Client loaded an older version than the current aggregate version.
    const response = await POST(
      makeRequest(body, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-01-01T00:00:00.000Z' }),
    )

    expect(response.status).toBe(409)
    const json = (await response.json()) as { code?: string }
    expect(json.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)
    // Conflict is detected before any write work.
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.persist).not.toHaveBeenCalled()
    expect(mockEm.commit).not.toHaveBeenCalled()
  })

  it('saves and returns the fresh version when the expected version matches', async () => {
    const response = await POST(
      makeRequest(body, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-06-01T00:00:00.000Z' }),
    )

    expect(response.status).toBe(200)
    const json = (await response.json()) as { ok?: boolean; version?: string | null }
    expect(json.ok).toBe(true)
    expect(json.version).toBe('2026-06-01T00:00:00.000Z')
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
  })

  it('rolls back a combined save if flushing metadata and definitions fails', async () => {
    mockEm.flush.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('[internal] Database unavailable'))
    const response = await POST(makeRequest({
      ...body,
      entityMetadata: { label: 'Draft label' },
    }))

    expect(response.status).toBe(500)
    expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ label: 'Draft label' }))
    expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ key: 'alpha' }))
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(invalidateDefinitionsCacheMock).not.toHaveBeenCalled()
  })

  it('returns the saved metadata version and flushes metadata before reading definitions', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce(approvedSelection)

    const response = await POST(makeRequest({
      ...body,
      entityMetadata: { label: 'Draft label' },
    }))

    expect(response.status).toBe(200)
    const result = await response.json() as { metadataVersion: string }
    const metadata = mockEm.persist.mock.calls.map(([record]) => record).find((record) => record.label === 'Draft label')
    expect(metadata).toMatchObject(selectedScope)
    expect(result.metadataVersion).toBe(metadata.updatedAt.toISOString())
    expect(mockEm.flush.mock.invocationCallOrder[0]).toBeLessThan(mockEm.find.mock.invocationCallOrder[0])
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
  })

  it('updates metadata and definitions within the approved selected organization', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce(approvedSelection)
    const selectedMetadata = {
      id: 'metadata-1',
      entityId: body.entityId,
      ...selectedScope,
      label: 'Original label',
      accessRestricted: true,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    }
    mockEm.findOne.mockResolvedValueOnce(selectedMetadata)

    const response = await POST(makeRequest({
      ...body,
      entityMetadata: { label: 'Updated label', expectedUpdatedAt: selectedMetadata.updatedAt.toISOString() },
    }))

    expect(response.status).toBe(200)
    expect(mockEm.findOne).toHaveBeenCalledTimes(1)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      'CustomEntity',
      { entityId: body.entityId, ...selectedScope },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    expect(mockEm.persist).toHaveBeenCalledWith(selectedMetadata)
    expect(selectedMetadata).toMatchObject({ label: 'Updated label', accessRestricted: true, ...selectedScope })
    expect(mockEm.create).toHaveBeenCalledWith('CustomFieldDef', expect.objectContaining(selectedScope))
    expect(mockGetGrantedFeatures.mock.calls).toEqual([
      ['user-1', selectedScope],
      ['user-1', selectedScope],
    ])
    expect(invalidateDefinitionsCacheMock).toHaveBeenCalledWith(undefined, { ...selectedScope, entityIds: [body.entityId] })
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a rejected selection', { ...homeScope, selectionRejected: true }],
    ['an empty organization scope', { ...homeScope, selectedId: null, filterIds: [], allowedIds: [] }],
    ['a home organization outside the allowed scope', {
      ...homeScope, selectedId: null, filterIds: ['org-2'], allowedIds: ['org-2'],
    }],
    ['a mismatched tenant', { ...homeScope, tenantId: 'tenant-2' }],
  ] satisfies Array<[string, OrganizationScope]>)('refuses %s before starting a write', async (_label, scope) => {
    mockResolveOrganizationScope.mockResolvedValueOnce(scope)

    await expect(POST(makeRequest({
      ...body,
      entityMetadata: { label: 'Updated label' },
    }))).rejects.toMatchObject({ status: 403 })

    expect(mockGetGrantedFeatures).not.toHaveBeenCalled()
    expect(mockEm.begin).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockEm.persist).not.toHaveBeenCalled()
  })

  it('stays additive: a save without the header proceeds unchanged', async () => {
    const response = await POST(makeRequest(body))

    expect(response.status).toBe(200)
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
  })

  it('does not lock when there is no current version (empty schema edge case)', async () => {
    resolveVersionMock.mockResolvedValue(null as unknown as string)

    const response = await POST(
      makeRequest(body, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-01-01T00:00:00.000Z' }),
    )

    expect(response.status).toBe(200)
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
  })
})
