/** @jest-environment node */

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'

const validateGuard = jest.fn()
const afterSuccess = jest.fn()
const getGrantedFeatures = jest.fn(async (subject: string) => subject === 'api_key:test-key' ? ['entities.test-key-guard'] : [])

type Where = Record<string, unknown>

const mockEm = {
  begin: jest.fn(async () => {}),
  commit: jest.fn(async () => {}),
  rollback: jest.fn(async () => {}),
  find: jest.fn(async (_entity: unknown, _where: Where) => [] as unknown[]),
  findOne: jest.fn(async (): Promise<Where | null> => null),
  create: jest.fn((_entity: unknown, data: Where) => ({ id: 'created-id', ...data })),
  persist: jest.fn(),
  flush: jest.fn(async () => {}),
}

const mockCache = {
  get: jest.fn(async () => null),
  set: jest.fn(async () => undefined),
  deleteByTags: jest.fn(async () => undefined),
}

const getModuleConfigValue = jest.fn(async () => false)

const container = {
  resolve: (key: string) => {
    if (key === 'rbacService') return { getGrantedFeatures }
    if (key === 'em') return mockEm
    if (key === 'cache') return mockCache
    if (key === 'moduleConfigService') return { getValue: getModuleConfigValue }
    return null
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))

const mockGetAuthFromRequest = jest.fn(async () => ({
  sub: 'api_key:test-key',
  isApiKey: true,
  userId: 'user-1',
  tenantId: 'tenant-1',
  orgId: 'org-1' as string | null,
  roles: ['admin'],
}))

const mockResolveOrganizationScopeForRequest = jest.fn(async (): Promise<Record<string, unknown>> => ({
  tenantId: 'tenant-1',
  selectedId: 'org-1',
}))

const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/entities/data/entities', () => ({
  CustomEntity: 'CustomEntity',
  CustomFieldDef: 'CustomFieldDef',
  CustomFieldEntityConfig: 'CustomFieldEntityConfig',
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({}),
}))

jest.mock('@open-mercato/shared/lib/entities/system-entities', () => ({
  isSystemEntitySelectable: () => true,
  filterSelectableSystemEntityIds: (ids: string[]) => ids,
}))

jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  SYSTEM_ENTITY_RECORDS_BLOCKED_CODE: 'SYSTEM_ENTITY_RECORDS_BLOCKED',
  isOrmBackedSystemEntityId: () => false,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
  getSelectedOrganizationFromRequest: (req: Request) => {
    const header = req.headers.get('cookie') ?? ''
    const match = /(?:^|;\s*)om_selected_org=([^;]+)/.exec(header)
    return match ? decodeURIComponent(match[1]) : null
  },
}))

jest.mock('../definitions.cache', () => ({
  invalidateDefinitionsCache: jest.fn(async () => undefined),
  createDefinitionsCacheKey: () => 'key',
  createDefinitionsCacheTags: () => [],
  ENTITY_DEFINITIONS_CACHE_TTL_MS: 1000,
}))

jest.mock('../../lib/fieldsets', () => ({
  loadEntityFieldsetConfigs: async () => new Map(),
  CustomFieldsetDefinition: class {},
  mergeEntityFieldsetConfig: (existing: unknown) => existing,
  normalizeEntityFieldsetConfig: () => ({ fieldsets: [], singleFieldsetPerRecord: true }),
}))

jest.mock('../../lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: async () => ({}),
}))

import { POST as ENTITIES_POST, DELETE as ENTITIES_DELETE } from '../entities'
import { POST as DEFINITIONS_POST, DELETE as DEFINITIONS_DELETE } from '../definitions'
import { POST as DEFINITIONS_BATCH_POST } from '../definitions.batch'
import { POST as DEFINITIONS_RESTORE_POST } from '../definitions.restore'
import { beginEntitiesMutationGuard, FIELD_DEFINITION_RESOURCE_KIND } from '../definitions.mutation-guard'

const allow = () => validateGuard.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
const block = () => validateGuard.mockResolvedValue({ ok: false, status: 423, body: { error: 'blocked by guard' } })

const jsonRequest = (url: string, method: string, body: unknown) =>
  new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('entities write routes — mutation guard lifecycle (issue #3226)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'api_key:test-key',
      isApiKey: true,
      userId: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    getModuleConfigValue.mockResolvedValue(false)
    registerMutationGuards([{
      moduleId: 'entities',
      guards: [{
        id: 'entities.test-guard',
        targetEntity: 'entities.*',
        features: ['entities.test-key-guard'],
        operations: ['create', 'update', 'delete'],
        validate: validateGuard,
        afterSuccess,
      }],
    }])
    mockEm.find.mockResolvedValue([] as unknown[])
    mockEm.findOne.mockResolvedValue(null)
    afterSuccess.mockResolvedValue(undefined)
  })

  afterEach(() => registerMutationGuards([]))

  describe('POST /api/entities/entities', () => {
    const body = { entityId: 'mod:thing', label: 'Thing' }

    it('blocks persistence when the guard rejects the mutation', async () => {
      block()
      const response = await ENTITIES_POST(jsonRequest('http://x/api/entities/entities', 'POST', body))
      expect(response.status).toBe(423)
      expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:test-key', { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(validateGuard).toHaveBeenCalledWith(
        expect.objectContaining({ resourceKind: 'entities.entity', operation: 'create', tenantId: 'tenant-1', userId: 'user-1' }),
      )
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(afterSuccess).not.toHaveBeenCalled()
    })

    it('runs the after-success hook once the write succeeds', async () => {
      allow()
      const response = await ENTITIES_POST(jsonRequest('http://x/api/entities/entities', 'POST', body))
      expect(response.status).toBe(200)
      expect(mockEm.flush).toHaveBeenCalled()
      expect(afterSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ resourceKind: 'entities.entity', operation: 'create' }),
      )
    })

    it('keeps entity creation guards and callbacks in the persisted organization when the selected organization differs', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-1', 'org-2'],
      })

      const response = await ENTITIES_POST(jsonRequest('http://x/api/entities/entities', 'POST', body))

      expect(response.status).toBe(200)
      expect(mockEm.findOne).toHaveBeenCalledWith('CustomEntity', {
        entityId: 'mod:thing',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:test-key', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(validateGuard).toHaveBeenCalledWith(expect.objectContaining({
        resourceKind: 'entities.entity',
        operation: 'create',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }))
      expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }))
    })
  })

  describe('DELETE /api/entities/entities', () => {
    const body = { entityId: 'mod:thing' }

    it('blocks deletion when the guard rejects the mutation', async () => {
      block()
      mockEm.findOne.mockResolvedValue({ id: 'ent-1', updatedAt: new Date() })
      const response = await ENTITIES_DELETE(jsonRequest('http://x/api/entities/entities', 'DELETE', body))
      expect(response.status).toBe(423)
      expect(validateGuard).toHaveBeenCalledWith(
        expect.objectContaining({ resourceKind: 'entities.entity', operation: 'delete' }),
      )
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('runs the after-success hook once the soft delete succeeds', async () => {
      allow()
      mockEm.findOne.mockResolvedValue({ id: 'ent-1', updatedAt: new Date() })
      const response = await ENTITIES_DELETE(jsonRequest('http://x/api/entities/entities', 'DELETE', body))
      expect(response.status).toBe(200)
      expect(mockEm.flush).toHaveBeenCalled()
      expect(afterSuccess).toHaveBeenCalled()
    })

    it('keeps entity deletion guards and callbacks in the persisted organization when the selected organization differs', async () => {
      allow()
      mockEm.findOne.mockResolvedValue({ id: 'ent-1', updatedAt: new Date() })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-1', 'org-2'],
      })

      const response = await ENTITIES_DELETE(jsonRequest('http://x/api/entities/entities', 'DELETE', body))

      expect(response.status).toBe(200)
      expect(mockEm.findOne).toHaveBeenCalledWith('CustomEntity', {
        entityId: 'mod:thing',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:test-key', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(validateGuard).toHaveBeenCalledWith(expect.objectContaining({
        resourceKind: 'entities.entity',
        operation: 'delete',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }))
      expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }))
    })
  })

  describe('POST /api/entities/definitions', () => {
    const body = { entityId: 'mod:thing', key: 'color', kind: 'text', configJson: { label: 'Color' } }

    it('blocks persistence when the guard rejects the mutation', async () => {
      block()
      const response = await DEFINITIONS_POST(jsonRequest('http://x/api/entities/definitions', 'POST', body))
      expect(response.status).toBe(423)
      expect(validateGuard).toHaveBeenCalledWith(
        expect.objectContaining({ resourceKind: 'entities.field_definition', operation: 'create' }),
      )
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('runs the after-success hook once the write succeeds', async () => {
      allow()
      const response = await DEFINITIONS_POST(jsonRequest('http://x/api/entities/definitions', 'POST', body))
      expect(response.status).toBe(200)
      expect(mockEm.flush).toHaveBeenCalled()
      expect(afterSuccess).toHaveBeenCalled()
    })
  })

  describe('DELETE /api/entities/definitions', () => {
    const body = { entityId: 'mod:thing', key: 'color' }

    it('blocks deletion when the guard rejects the mutation', async () => {
      block()
      mockEm.findOne.mockResolvedValue({ id: 'def-1', updatedAt: new Date() })
      const response = await DEFINITIONS_DELETE(jsonRequest('http://x/api/entities/definitions', 'DELETE', body))
      expect(response.status).toBe(423)
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('runs the after-success hook once the soft delete succeeds', async () => {
      allow()
      mockEm.findOne.mockResolvedValue({ id: 'def-1', updatedAt: new Date() })
      const response = await DEFINITIONS_DELETE(jsonRequest('http://x/api/entities/definitions', 'DELETE', body))
      expect(response.status).toBe(200)
      expect(afterSuccess).toHaveBeenCalled()
    })
  })

  describe('POST /api/entities/definitions/batch', () => {
    const body = { entityId: 'mod:thing', definitions: [{ key: 'color', kind: 'text' }] }

    it.each([false, true])('preserves restriction when a guard clears the decision (existing=%s)', async (existing) => {
      const entity = { id: 'restricted-entity', entityId: 'mod:thing', accessRestricted: true, updatedAt: new Date() }
      if (existing) mockEm.findOne.mockResolvedValueOnce(entity)
      getModuleConfigValue.mockResolvedValue(true)
      validateGuard.mockImplementation(async (input: { resourceKind: string }) => ({
        ok: true,
        ...(input.resourceKind === 'entities.entity' ? { modifiedPayload: { accessRestricted: undefined } } : {}),
      }))
      const response = await DEFINITIONS_BATCH_POST(jsonRequest('http://x/api/entities/definitions/batch', 'POST', {
        entityId: 'mod:thing', definitions: [], entityMetadata: { label: 'Restricted', accessRestricted: false },
      }))
      expect(response.status).toBe(200)
      const saved = mockEm.persist.mock.calls.map(([record]) => record as Record<string, unknown>)
        .find((record) => record.label === 'Restricted')
      expect(saved).toMatchObject({ accessRestricted: true })
      if (!existing) expect(getModuleConfigValue).toHaveBeenCalledWith('entities', 'newEntitiesRestrictedByDefault', expect.anything())
    })

    it('blocks the batch before opening a transaction when the guard rejects', async () => {
      block()
      const response = await DEFINITIONS_BATCH_POST(jsonRequest('http://x/api/entities/definitions/batch', 'POST', body))
      expect(response.status).toBe(423)
      expect(validateGuard).toHaveBeenCalledWith(
        expect.objectContaining({ resourceKind: 'entities.field_definition', operation: 'update' }),
      )
      expect(mockEm.begin).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('runs the after-success hook once the batch commits', async () => {
      allow()
      const response = await DEFINITIONS_BATCH_POST(jsonRequest('http://x/api/entities/definitions/batch', 'POST', body))
      expect(response.status).toBe(200)
      expect(mockEm.commit).toHaveBeenCalled()
      expect(afterSuccess).toHaveBeenCalled()
    })
  })

  describe('POST /api/entities/definitions/restore', () => {
    const body = { entityId: 'mod:thing', key: 'color' }

    it('keeps a reserved address definition inactive on restore', async () => {
      allow()
      const request = { entityId: 'customers:customer_address', key: 'tax_id' }
      mockEm.findOne.mockResolvedValue({ ...request, id: 'def-1', kind: 'text', isActive: false })
      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', request))
      expect(response.status).toBe(400)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(afterSuccess).not.toHaveBeenCalled()
    })

    it('blocks the restore when the guard rejects the mutation', async () => {
      block()
      mockEm.findOne.mockResolvedValue({ id: 'def-1', updatedAt: new Date() })
      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))
      expect(response.status).toBe(423)
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('runs the after-success hook once the restore succeeds', async () => {
      allow()
      mockEm.findOne.mockResolvedValue({ id: 'def-1', updatedAt: new Date() })
      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))
      expect(response.status).toBe(200)
      expect(afterSuccess).toHaveBeenCalled()
    })

    it('allows an org-less admin with authorized selected organization and runs mutation guards in that org', async () => {
      allow()
      mockGetAuthFromRequest.mockResolvedValue({
        sub: 'api_key:test-key',
        isApiKey: true,
        userId: 'user-1',
        tenantId: 'tenant-1',
        orgId: null,
        roles: ['admin'],
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-2'],
      })
      mockEm.findOne.mockResolvedValue({ id: 'def-2', key: 'color', kind: 'text', updatedAt: new Date() })

      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))

      expect(response.status).toBe(200)
      expect(mockEm.findOne).toHaveBeenCalledWith('CustomFieldDef', {
        entityId: 'mod:thing',
        key: 'color',
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
      expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:test-key', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
      expect(validateGuard).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: 'org-2',
          resourceId: 'def-2',
        }),
      )
      expect(afterSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: 'org-2',
        }),
      )
    })

    it('evaluates mutation guards against the selected organization instead of raw home auth.orgId', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-1', 'org-2'],
      })
      mockEm.findOne.mockResolvedValue({ id: 'def-2', key: 'color', kind: 'text', updatedAt: new Date() })

      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))

      expect(response.status).toBe(200)
      expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:test-key', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
      expect(getGrantedFeatures).not.toHaveBeenCalledWith('api_key:test-key', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(validateGuard).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-2' }))
    })

    it('returns 422 without clearing om_selected_org when selectionRejected is true', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        selectionRejected: true,
      })

      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))

      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(mockEm.findOne).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it.each([
      ['empty allowedIds', { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: [] }],
      ['empty filterIds', { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: ['org-1'] }],
      ['cross-tenant mismatch', { tenantId: 'tenant-2', selectedId: 'org-2', filterIds: ['org-2'], allowedIds: ['org-2'] }],
      ['finite multi-org scope with null selectedId', { tenantId: 'tenant-1', selectedId: null, filterIds: ['org-1', 'org-2'], allowedIds: ['org-1', 'org-2'] }],
    ])('returns 403 for %s before querying DB', async (_label, scope) => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)

      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))

      expect(response.status).toBe(403)
      expect(mockEm.findOne).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    it('returns 403 when selection is rejected by feature scope', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: [],
        allowedIds: ['org-1'],
        selectionRejected: true,
      })
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

      const response = await DEFINITIONS_RESTORE_POST(jsonRequest('http://x/api/entities/definitions/restore', 'POST', body))

      expect(response.status).toBe(403)
      expect(mockEm.findOne).not.toHaveBeenCalled()
    })
  })

  describe('beginEntitiesMutationGuard direct organization scope resolution', () => {
    const auth = {
      sub: 'api_key:test-key',
      isApiKey: true,
      userId: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
    }

    it('resolves authorized organizationId via resolveOrganizationScopeForRequest when omitted by caller', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-1', 'org-2'],
      })

      const handle = await beginEntitiesMutationGuard({
        container: container as never,
        auth: auth as never,
        req: jsonRequest('http://x/api/entities/definitions', 'POST', {}),
        resourceKind: FIELD_DEFINITION_RESOURCE_KIND,
        resourceId: 'def-9',
        operation: 'update',
      })

      expect(handle.blockedResponse).toBeNull()
      expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:test-key', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
      expect(validateGuard).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      }))
    })

    it('blocks with 422 when omitted organizationId resolves to selectionRejected', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        selectionRejected: true,
      })

      const handle = await beginEntitiesMutationGuard({
        container: container as never,
        auth: auth as never,
        req: jsonRequest('http://x/api/entities/definitions', 'POST', {}),
        resourceKind: FIELD_DEFINITION_RESOURCE_KIND,
        resourceId: 'def-9',
        operation: 'update',
      })

      expect(handle.blockedResponse?.status).toBe(422)
      await expect(handle.blockedResponse?.json()).resolves.toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(validateGuard).not.toHaveBeenCalled()
    })

    it('blocks with 403 when omitted organizationId resolves to an empty organization scope', async () => {
      allow()
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })

      const handle = await beginEntitiesMutationGuard({
        container: container as never,
        auth: auth as never,
        req: jsonRequest('http://x/api/entities/definitions', 'POST', {}),
        resourceKind: FIELD_DEFINITION_RESOURCE_KIND,
        resourceId: 'def-9',
        operation: 'update',
      })

      expect(handle.blockedResponse?.status).toBe(403)
      expect(validateGuard).not.toHaveBeenCalled()
    })
  })
})
