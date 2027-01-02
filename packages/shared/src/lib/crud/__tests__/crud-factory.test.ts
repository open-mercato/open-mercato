jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

// Default behavior matches production's fallback-translator shape for a key with no
// dictionary entry (`dict[key] ?? fallback ?? key`) — shared has no domain dictionary to
// consult, so every existing test observes the same pass-through it always has. Individual
// tests override `mockTranslate` to prove `handleError` actually routes a CrudHttpError body
// through the resolved `translate()` instead of forwarding it verbatim (#5727).
const mockTranslate = jest.fn((key: string, fallback?: string) => fallback ?? key)
const mockResolveTranslations = jest.fn(async () => ({ t: mockTranslate, translate: mockTranslate }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
}))

import { makeCrudRoute, type CrudCtx, type ListConfig } from '@open-mercato/shared/lib/crud/factory'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import * as crudCacheHelpers from '@open-mercato/shared/lib/crud/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '@open-mercato/shared/lib/encryption/aes'
import type { CrudWriteGuardConfig } from '@open-mercato/shared/lib/crud/write-payload'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import {
  findApiRouteManifestMatch,
  type ApiRouteManifestEntry,
} from '@open-mercato/shared/modules/registry'
import {
  clearOptimisticLockReadersForTests,
  getAllOptimisticLockReaders,
  registerOptimisticLockReaders,
} from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { buildCustomFieldFiltersFromQuery, loadCustomFieldDefinitionIndex, splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import {
  registerLoggerExtension,
  resetLoggerExtension,
  type LoggerExtensionRecord,
} from '@open-mercato/shared/lib/logger'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { createOptimisticLockGuardService } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { normalizeFilters } from '@open-mercato/shared/lib/query/join-utils'
import { registerExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { z } from 'zod'
import { NotFoundError as MikroOrmNotFoundError, ValidationError as MikroOrmValidationError } from '@mikro-orm/core'

// Keep the real custom-field helpers but spy on the definition loader so we can
// assert the factory skips the second DB round-trip when the query engine has
// already resolved definitions (issue #2133).
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/custom-fields')
  return { ...actual, loadCustomFieldDefinitionIndex: jest.fn(async () => new Map()) }
})

// ---- Mocks ----
const mockEventBus = { emitEvent: jest.fn() }
const defaultOrganizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const defaultTenantId = '123e4567-e89b-12d3-a456-426614174000'
type MockOrganizationScope = {
  selectionRejected?: boolean
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
}

type Rec = { id: string; organizationId: string; tenantId: string; title?: string; isDone?: boolean; deletedAt?: Date | null }
let db: Record<string, Rec>
let idSeq = 1
let commandBus: { execute: jest.Mock }
let crudMutationGuardService: { validateMutation: jest.Mock; afterMutationSuccess: jest.Mock } | null
let mockOrganizationScopeOverride: MockOrganizationScope | null
let mockActorOrganizationId: string | null

const em = {
  getMetadata: jest.fn<{
    find: (entityName: string) => { properties: Record<string, { fieldNames: string[] }> }
  } | undefined, []>(),
  transactional: async (cb: () => any) => {
    const snapshot = Object.fromEntries(Object.entries(db).map(([key, value]) => [key, { ...value }]))
    try {
      return await cb()
    } catch (error) {
      for (const key of Object.keys(db)) delete db[key]
      Object.assign(db, snapshot)
      throw error
    }
  },
  create: (_cls: any, data: any) => ({ ...data, id: `id-${idSeq++}` }),
  persist(entity: Rec) {
    db[entity.id] = { ...(db[entity.id] || {} as any), ...entity }
    return { flush: async () => undefined }
  },
  remove(entity: Rec) {
    delete db[entity.id]
    return { flush: async () => undefined }
  },
  findOne: async (_entity: any, where: any) => (em.getRepository(_entity).findOne(where) as any),
  getRepository: (_cls: any) => ({
    find: async (where: any) => Object.values(db).filter((r) => {
      const idClause = where.id
      const matchesId = !idClause
        ? true
        : (typeof idClause === 'string'
          ? r.id === idClause
          : (typeof idClause === 'object' && Array.isArray(idClause.$in))
            ? idClause.$in.includes(r.id)
            : (typeof idClause === 'object' && typeof idClause.$eq === 'string')
              ? r.id === idClause.$eq
              : true)
      const orgClause = where.organizationId
      const matchesOrg = !orgClause
        ? true
        : (typeof orgClause === 'object' && Array.isArray(orgClause.$in))
          ? orgClause.$in.includes(r.organizationId)
          : r.organizationId === orgClause
      const matchesTenant = !where.tenantId || r.tenantId === where.tenantId
      const matchesDeleted = where.deletedAt === null ? !r.deletedAt : true
      return matchesId && matchesOrg && matchesTenant && matchesDeleted
    }),
    findOne: async (where: any) => Object.values(db).find((r) => {
      if (r.id !== where.id) return false
      const orgClause = where.organizationId
      const matchesOrg = !orgClause
        ? true
        : (typeof orgClause === 'object' && Array.isArray(orgClause.$in))
          ? orgClause.$in.includes(r.organizationId)
          : r.organizationId === orgClause
      return matchesOrg && r.tenantId === where.tenantId
    }) || null,
    remove(entity: Rec) {
      delete db[entity.id]
      return { flush: async () => undefined }
    },
  }),
}

const queryEngine = {
  query: jest.fn(async (_entityId: any, _q: any) => ({ items: [{ id: 'id-1', title: 'A', is_done: false, organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tenant_id: '123e4567-e89b-12d3-a456-426614174000' }], total: 1 })),
}

const mockDataEngine = {
  __pendingSideEffects: [] as any[],
  __defaultIndexer: null as any,
  __indexedDefaultEntityClass: false,
  createOrmEntity: jest.fn(async ({ entity, data }: any) => {
    const created = em.create(entity, data)
    await em.persist(created as any).flush()
    return created
  }),
  updateOrmEntity: jest.fn(async ({ entity, where, apply }: any) => {
    const current = await (em.getRepository(entity).findOne(where) as any)
    if (!current) return null
    await apply(current)
    await em.persist(current).flush()
    return current
  }),
  deleteOrmEntity: jest.fn(async ({ entity, where, soft, softDeleteField }: any) => {
    const repo = em.getRepository(entity)
    const current = await (repo.findOne(where) as any)
    if (!current) return null
    if (soft !== false) { (current as any)[softDeleteField || 'deletedAt'] = new Date(); await em.persist(current).flush() }
    else await repo.remove(current).flush()
    return current
  }),
  setCustomFields: jest.fn(async (args: any) => {
    await (setRecordCustomFields as any)(em, args)
  }),
  emitOrmEntityEvent: jest.fn(async (_entry: any) => {}),
  markOrmEntityChange: jest.fn(function (this: any, entry: any) {
    if (!entry || !entry.entity) return
    const defaultIndexer = this.__defaultIndexer
    const indexer = entry.indexer
      ?? (defaultIndexer && entry.entity instanceof defaultIndexer.entityClass ? defaultIndexer.indexer : undefined)
    this.__pendingSideEffects.push(indexer ? { ...entry, indexer } : entry)
  }),
  flushOrmEntityChanges: jest.fn(async function (this: any) {
    while (this.__pendingSideEffects.length > 0) {
      const next = this.__pendingSideEffects.shift()
      if (next.indexer && this.__defaultIndexer && next.entity instanceof this.__defaultIndexer.entityClass) {
        this.__indexedDefaultEntityClass = true
      }
      await this.emitOrmEntityEvent(next)
    }
  }),
  // Mirrors DefaultDataEngine's route-declared indexer default (#5741) so the factory's
  // command path exercises the same contract it does against the real engine.
  setDefaultIndexerConfig: jest.fn(function (this: any, config: any) {
    this.__defaultIndexer = config
    this.__indexedDefaultEntityClass = false
  }),
  hasIndexedDefaultEntityClass: jest.fn(function (this: any) {
    return this.__indexedDefaultEntityClass === true
  }),
}

const accessLogService = {
  log: jest.fn(async () => {}),
}

const crudCacheStore = new Map<string, unknown>()
const crudCache = {
  get: jest.fn(async (key: string) => crudCacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => { crudCacheStore.set(key, value) }),
  delete: jest.fn(async (key: string) => { crudCacheStore.delete(key) }),
  deleteByTags: jest.fn(async () => 0),
}

const resolveContainerValue = jest.fn((name: string) => ({
  em,
  queryEngine,
  cache: crudCache,
  eventBus: mockEventBus,
  dataEngine: mockDataEngine,
  accessLogService,
  commandBus,
  crudMutationGuardService,
} as any)[name])

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: resolveContainerValue,
  })
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const auth = {
    sub: 'u1',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    roles: ['admin'],
  }
  return {
    getAuthFromCookies: async () => auth,
    getAuthFromRequest: async () => ({ ...auth, orgId: mockActorOrganizationId }),
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => mockOrganizationScopeOverride ?? ({
    selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
  })),
}))

const setRecordCustomFields = jest.fn(async () => {})
jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: (...args: any[]) => (setRecordCustomFields as any)(...args)
}))

// Fake entity class
class Todo {}

describe('CRUD Factory', () => {
  beforeEach(() => {
    db = {}
    idSeq = 1
    jest.clearAllMocks()
    accessLogService.log.mockClear()
    crudCacheStore.clear()
    mockDataEngine.__pendingSideEffects = []
    mockDataEngine.__defaultIndexer = null
    mockDataEngine.__indexedDefaultEntityClass = false
    mockOrganizationScopeOverride = null
    mockActorOrganizationId = defaultOrganizationId
    commandBus = {
      execute: jest.fn(async () => ({ result: {}, logEntry: { id: 'log-1' } })),
    }
    crudMutationGuardService = null
    registerApiInterceptors([])
    registerMutationGuards([])
  })

  const querySchema = z.object({
    page: z.coerce.number().default(1),
    pageSize: z.coerce.number().default(50),
    sortField: z.string().default('id'),
    sortDir: z.enum(['asc','desc']).default('asc'),
    format: z.enum(['csv', 'json', 'xml', 'markdown']).optional(),
  })
  const createSchema = z.object({ title: z.string().min(1), is_done: z.boolean().optional().default(false), cf_priority: z.number().optional() })
  const updateSchema = z.object({ id: z.string(), title: z.string().optional(), is_done: z.boolean().optional(), cf_priority: z.number().optional() })

  const route = makeCrudRoute({
    metadata: { GET: { requireAuth: true }, POST: { requireAuth: true }, PUT: { requireAuth: true }, DELETE: { requireAuth: true } },
    orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
    events: { module: 'example', entity: 'todo', persistent: true },
    indexer: { entityType: 'example.todo' },
    list: {
      schema: querySchema,
      entityId: 'example.todo',
      fields: ['id','title','is_done'],
      sortFieldMap: { id: 'id', title: 'title' },
      buildFilters: () => ({} as any),
      transformItem: (i: any) => ({ id: i.id, title: i.title, is_done: i.is_done }),
      allowCsv: true,
      csv: { headers: ['id','title','is_done'], row: (t) => [t.id, t.title, t.is_done ? '1' : '0'], filename: 'todos.csv' }
    },
    create: {
      schema: createSchema,
      mapToEntity: (input) => ({ title: (input as any).title, isDone: !!(input as any).is_done }),
      customFields: { enabled: true, entityId: 'example.todo', pickPrefixed: true },
    },
    update: {
      schema: updateSchema,
      applyToEntity: (e, input) => { if ((input as any).title !== undefined) (e as any).title = (input as any).title; if ((input as any).is_done !== undefined) (e as any).isDone = !!(input as any).is_done },
      customFields: { enabled: true, entityId: 'example.todo', pickPrefixed: true },
    },
    del: { idFrom: 'query', softDelete: true },
  })

  const scopeTestUrl = 'http://x/api/example/todos?id=123e4567-e89b-12d3-a456-426614174002'
  const scopeWriteMethods = ['POST', 'PUT', 'DELETE'] as const

  function createScopeRequest(method: 'GET' | typeof scopeWriteMethods[number]) {
    const body = method === 'POST' || method === 'PUT'
      ? JSON.stringify({ id: '123e4567-e89b-12d3-a456-426614174002', title: 'Scope fixture' })
      : undefined
    return new Request(scopeTestUrl, { method, body })
  }

  it.each(['GET', ...scopeWriteMethods] as const)('stops %s when request scope resolution fails', async (method) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockRejectedValueOnce(new Error('Mock scope lookup failure'))
    const request = createScopeRequest(method)

    const response = await route[method](request)

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toMatchObject({
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    })
    expect(resolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })

  it.each(['GET', ...scopeWriteMethods] as const)('returns 503 DATABASE_UNAVAILABLE for %s when request scope resolution fails with a transient DB error (#14325)', async (method) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockRejectedValueOnce(
      new Error('timeout exceeded when trying to connect'),
    )
    const request = createScopeRequest(method)

    const response = await route[method](request)

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('2')
    await expect(response.json()).resolves.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
    })
    expect(resolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })

  it('stops a list when scope resolution fails for an actor without a home organization', async () => {
    mockActorOrganizationId = null
    jest.mocked(resolveOrganizationScopeForRequest).mockRejectedValueOnce(new Error('Mock scope lookup failure'))

    const response = await route.GET(createScopeRequest('GET'))

    expect(response.status).toBe(500)
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })

  it('uses the resolver fallback when the scope dependencies are absent', async () => {
    const actualResolver = jest.requireActual<{
      resolveOrganizationScopeForRequest: typeof resolveOrganizationScopeForRequest
    }>('@open-mercato/core/modules/directory/utils/organizationScope')
    jest.mocked(resolveOrganizationScopeForRequest).mockImplementationOnce(actualResolver.resolveOrganizationScopeForRequest)

    const response = await route.POST(createScopeRequest('POST'))

    expect(response.status).toBe(201)
    expect(mockDataEngine.createOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ organizationId: defaultOrganizationId, tenantId: defaultTenantId }),
    }))
  })

  it('uses the resolved tenant on a tenant-only route with no organization selected', async () => {
    const tenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    mockOrganizationScopeOverride = { tenantId, selectedId: null, filterIds: null, allowedIds: null }
    const tenantRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, orgField: null, tenantField: 'tenantId' },
      list: { schema: querySchema, entityId: 'example.todo', fields: ['id'] },
      indexer: { entityType: 'example.todo' },
    })

    const response = await tenantRoute.GET(createScopeRequest('GET'))

    expect(response.status).toBe(200)
    expect(queryEngine.query).toHaveBeenCalledWith('example.todo', expect.objectContaining({ tenantId }))
    expect(queryEngine.query.mock.calls[0]?.[1].organizationIds).toBeUndefined()
  })

  it('uses the organization IDs supplied by a request-bound scope even without a selected organization', async () => {
    const permittedOrgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    mockOrganizationScopeOverride = {
      tenantId: defaultTenantId,
      selectedId: null,
      filterIds: [permittedOrgId],
      allowedIds: [permittedOrgId],
    }

    const response = await route.GET(createScopeRequest('GET'))

    expect(response.status).toBe(200)
    expect(queryEngine.query).toHaveBeenCalledWith('example.todo', expect.objectContaining({
      tenantId: defaultTenantId,
      organizationIds: [permittedOrgId],
    }))
  })

  it.each(scopeWriteMethods)('returns the scope-required code for %s with no concrete organization', async (method) => {
    mockOrganizationScopeOverride = {
      selectedId: null, filterIds: null, allowedIds: null, tenantId: defaultTenantId,
    }
    mockTranslate.mockImplementation((key: string, fallback?: string) =>
      key === 'api.errors.organizationRequired' ? 'Wymagany jest kontekst organizacji' : fallback ?? key,
    )

    const response = await route[method](createScopeRequest(method))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_scope_required', error: 'Wymagany jest kontekst organizacji',
    })
    mockTranslate.mockImplementation((key: string, fallback?: string) => fallback ?? key)
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
    expect(mockDataEngine.updateOrmEntity).not.toHaveBeenCalled()
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it.each(['GET', 'POST', 'PUT', 'DELETE'] as const)('%s translates a rejected organization selection before any record operation', async (method) => {
    mockOrganizationScopeOverride = {
      tenantId: defaultTenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [defaultOrganizationId],
      selectionRejected: true,
    }
    const message = 'Wybrana organizacja jest niedostępna. Wybierz inną organizację i spróbuj ponownie.'
    mockTranslate.mockImplementation((key: string, fallback?: string) => key === 'api.errors.organizationSelectionInvalid' ? message : fallback ?? key)
    const response = await route[method](new Request('http://x/api/example/todos?id=missing', {
      method,
      ...(method === 'POST' || method === 'PUT' ? {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'missing', title: 'Changed' }),
      } : {}),
    }))
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: message, code: 'organization_selection_invalid' })
    expect(mockTranslate).toHaveBeenCalledWith('api.errors.organizationSelectionInvalid', expect.any(String))
    expect(response.headers.get('set-cookie')).toEqual(method === 'GET' ? expect.stringContaining('om_selected_org=') : null)
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
    expect(mockDataEngine.updateOrmEntity).not.toHaveBeenCalled()
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
    expect(db).toEqual({})
    mockTranslate.mockReset().mockImplementation((key: string, fallback?: string) => fallback ?? key)
  })

  it('GET returns JSON list via QueryEngine', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.length).toBe(1)
    expect(body.total).toBe(1)
    expect(body.items[0]).toEqual({ id: 'id-1', title: 'A', is_done: false })
    expect(accessLogService.log).toHaveBeenCalledTimes(1)
    expect(accessLogService.log).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'example.todo',
      resourceId: 'id-1',
      accessType: 'read',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      actorUserId: 'u1',
      fields: expect.arrayContaining(['id', 'title', 'is_done']),
      context: expect.objectContaining({
        resultCount: 1,
        accessType: 'read',
        queryKeys: expect.arrayContaining(['page', 'pageSize', 'sortField', 'sortDir']),
      }),
    }))
  })

  describe('soft-deleted list visibility (#9154)', () => {
    const liveRow = { id: 'live', title: 'Visible', deleted_at: null }
    const deletedRow = { id: 'deleted', title: 'Retracted', deleted_at: '2026-01-01T00:00:00Z' }

    function makeDeletedRoute(allowWithDeleted?: boolean, useQueryEngine = true) {
      return makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: z.object({ withDeleted: z.string().optional() }),
          allowWithDeleted,
          ...(useQueryEngine ? { entityId: 'example.todo', fields: ['id', 'title', 'deleted_at'] } : {}),
          export: { enabled: true, formats: ['json'] },
        },
      })
    }

    function queueDeletedRows() {
      queryEngine.query.mockImplementationOnce(async (_entityId: string, options: { withDeleted?: boolean }) => {
        const items = options.withDeleted ? [liveRow, deletedRow] : [liveRow]
        return { items, total: items.length }
      })
    }

    it.each([undefined, false])('ignores withDeleted=true when allowWithDeleted is %s despite the schema declaration', async (allowWithDeleted) => {
      queueDeletedRows()
      const response = await makeDeletedRoute(allowWithDeleted).GET(new Request('http://x/api/example/todos?withDeleted=true'))
      expect(response.status).toBe(200)
      expect((await response.json()).items).toEqual([liveRow])
      expect(queryEngine.query).toHaveBeenLastCalledWith('example.todo', expect.objectContaining({
        withDeleted: false,
        tenantId: defaultTenantId,
        organizationIds: [defaultOrganizationId],
      }))
    })

    it('ignores a raw flag stripped by the default route schema', async () => {
      queueDeletedRows()
      const response = await route.GET(new Request('http://x/api/example/todos?withDeleted=true'))
      expect(response.status).toBe(200)
      expect((await response.json()).items.map((item: { id: string }) => item.id)).toEqual(['live'])
      expect(queryEngine.query).toHaveBeenLastCalledWith('example.todo', expect.objectContaining({ withDeleted: false }))
    })

    it.each([
      ['true', true], ['1', true], ['yes', true], ['on', true],
      ['false', false], ['0', false], ['no', false], ['off', false], ['', false], ['invalid', false],
    ])('allows opted-in routes to parse withDeleted=%s as %s', async (token, expected) => {
      queueDeletedRows()
      const response = await makeDeletedRoute(true).GET(new Request(`http://x/api/example/todos?withDeleted=${token}`))
      expect(response.status).toBe(200)
      expect((await response.json()).items).toEqual(expected ? [liveRow, deletedRow] : [liveRow])
    })

    it.each([true, 1, ['true'], { value: 'true' }, null])('ignores non-string withDeleted values supplied by an interceptor: %j', async (withDeleted) => {
      registerApiInterceptors([{
        moduleId: 'example',
        interceptors: [{
          id: 'example.rewrite-deletion-flag',
          targetRoute: 'example/todos',
          methods: ['GET'],
          async before() {
            return { ok: true, query: { withDeleted } }
          },
        }],
      }])
      const interceptedRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: z.object({ withDeleted: z.unknown().optional() }),
          allowWithDeleted: true,
          entityId: 'example.todo',
          fields: ['id', 'title', 'deleted_at'],
        },
      })
      queueDeletedRows()

      const response = await interceptedRoute.GET(new Request('http://x/api/example/todos?withDeleted=true'))

      expect(response.status).toBe(200)
      expect((await response.json()).items).toEqual([liveRow])
      expect(queryEngine.query).toHaveBeenLastCalledWith('example.todo', expect.objectContaining({ withDeleted: false }))
    })

    it('keeps deleted rows hidden on an opted-in route when the flag is absent', async () => {
      queueDeletedRows()
      const response = await makeDeletedRoute(true).GET(new Request('http://x/api/example/todos'))
      expect(response.status).toBe(200)
      expect((await response.json()).items).toEqual([liveRow])
    })

    it.each([false, true])('applies the explicit opt-in policy to full exports (allowWithDeleted=%s)', async (allowWithDeleted) => {
      queueDeletedRows()
      const response = await makeDeletedRoute(allowWithDeleted).GET(new Request('http://x/api/example/todos?withDeleted=true&format=json&exportScope=full'))
      expect(response.status).toBe(200)
      const exported = await response.json()
      expect(JSON.stringify(exported)).toContain('Visible')
      expect(JSON.stringify(exported).includes('Retracted')).toBe(allowWithDeleted)
      expect(queryEngine.query).toHaveBeenLastCalledWith('example.todo', expect.objectContaining({ withDeleted: allowWithDeleted }))
    })

    it.each([undefined, false, true])('applies the opt-in policy to the ORM fallback (allowWithDeleted=%s)', async (allowWithDeleted) => {
      db = {
        live: { id: 'live', title: 'Visible', organizationId: defaultOrganizationId, tenantId: defaultTenantId },
        deleted: { id: 'deleted', title: 'Retracted', deletedAt: new Date(), organizationId: defaultOrganizationId, tenantId: defaultTenantId },
      }
      const response = await makeDeletedRoute(allowWithDeleted, false).GET(new Request('http://x/api/example/todos?withDeleted=true'))
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.items.map((item: { id: string }) => item.id)).toEqual(allowWithDeleted ? ['live', 'deleted'] : ['live'])
      expect(queryEngine.query).not.toHaveBeenCalled()
    })

    it('separates opted-in cached results from default-hidden routes and legacy cache keys', async () => {
      const cacheEnabled = jest.spyOn(crudCacheHelpers, 'isCrudCacheEnabled').mockReturnValue(true)
      try {
        queueDeletedRows()
        queueDeletedRows()
        const request = new Request('http://x/api/example/todos?withDeleted=true')
        const allowedResponse = await makeDeletedRoute(true).GET(request)
        expect((await allowedResponse.json()).items).toEqual([liveRow, deletedRow])
        const allowedKey = crudCache.get.mock.calls.at(-1)?.[0] ?? ''
        expect(allowedKey).toContain('deletedPolicy:allowed')
        const legacyKey = allowedKey.replace('|deletedPolicy:allowed', '')
        expect(legacyKey).toBeDefined()
        crudCacheStore.set(legacyKey, { payload: { items: [liveRow, deletedRow], total: 2 } })
        const hiddenRoute = makeDeletedRoute()
        const hiddenResponse = await hiddenRoute.GET(request)
        expect((await hiddenResponse.json()).items).toEqual([liveRow])
        expect(crudCache.get.mock.calls.at(-1)?.[0]).toContain('deletedPolicy:hidden')
        const cachedResponse = await hiddenRoute.GET(request)
        expect((await cachedResponse.json()).items).toEqual([liveRow])
        expect(queryEngine.query).toHaveBeenCalledTimes(2)
      } finally {
        cacheEnabled.mockRestore()
      }
    })

    it('keeps cached deleted rows out of a later response when an interceptor disables visibility', async () => {
      const cacheEnabled = jest.spyOn(crudCacheHelpers, 'isCrudCacheEnabled').mockReturnValue(true)
      let interceptedFlag = 'true'
      registerApiInterceptors([{
        moduleId: 'example',
        interceptors: [{
          id: 'example.rewrite-deletion-flag',
          targetRoute: 'example/todos',
          methods: ['GET'],
          async before() {
            return { ok: true, query: { withDeleted: interceptedFlag } }
          },
        }],
      }])
      const optedInRoute = makeDeletedRoute(true)
      const request = new Request('http://x/api/example/todos?withDeleted=true')
      try {
        queueDeletedRows()
        const allowed = await optedInRoute.GET(request)
        expect((await allowed.json()).items).toEqual([liveRow, deletedRow])

        interceptedFlag = 'false'
        queueDeletedRows()
        const hidden = await optedInRoute.GET(request)
        expect((await hidden.json()).items).toEqual([liveRow])
        expect(queryEngine.query).toHaveBeenCalledTimes(2)
      } finally {
        cacheEnabled.mockRestore()
      }
    })
  })

  it('GET returns an empty page before hooks, cache, query engine, EM, RBAC, or data engine for explicit empty scope', async () => {
    const beforeList = jest.fn()
    const emptyScopeRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema,
        entityId: 'example.todo',
        fields: ['id', 'title'],
        buildFilters: () => ({} as any),
      },
      hooks: { beforeList },
    })
    mockOrganizationScopeOverride = {
      tenantId: defaultTenantId,
      selectedId: defaultOrganizationId,
      filterIds: [],
      allowedIds: [defaultOrganizationId],
    }

    const response = await emptyScopeRoute.GET(new Request('http://x/api/example/todos?page=4&pageSize=15'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 4,
      pageSize: 15,
      totalPages: 0,
    })
    expect(beforeList).not.toHaveBeenCalled()
    expect(resolveContainerValue).not.toHaveBeenCalled()
    expect(crudCache.get).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
    expect(accessLogService.log).not.toHaveBeenCalled()
  })

  it('GET spreads totalIsCapped only when the engine reports a capped count', async () => {
    queryEngine.query.mockResolvedValueOnce({
      items: [{ id: 'id-1', title: 'A', is_done: false }],
      total: 10_000,
      page: 1,
      pageSize: 10,
      meta: { listCountCapWarning: { entity: 'example.todo', cap: 10_000 } },
    })
    const res = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(10_000)
    expect(body.totalIsCapped).toBe(true)
    expect(body.meta.listCountCapWarning).toEqual({ entity: 'example.todo', cap: 10_000 })
  })

  it('GET omits totalIsCapped entirely for exact totals', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    const body = await res.json()
    expect('totalIsCapped' in body).toBe(false)
  })

  const makeDecoratedRoute = () => makeCrudRoute({
    metadata: { GET: { requireAuth: true } },
    orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
    indexer: { entityType: 'example.todo' },
    list: {
      schema: querySchema,
      entityId: 'example.todo',
      fields: ['id', 'title'],
      buildFilters: () => ({} as any),
      decorateCustomFields: { entityIds: 'example.todo' },
    },
  })

  const colorDefinitionIndex = () => new Map([
    ['color', [{ key: 'color', label: 'Color', kind: 'text', multi: false, dictionaryId: null, organizationId: null, tenantId: null, priority: 0, updatedAt: 0 }]],
  ])

  it('reuses query engine custom-field definitions and skips the second DB load (#2133)', async () => {
    const loadIndexMock = loadCustomFieldDefinitionIndex as unknown as jest.Mock
    const cfRoute = makeDecoratedRoute()
    queryEngine.query.mockResolvedValueOnce({
      items: [{ id: 'id-1', title: 'A', cf_color: 'blue', organization_id: defaultOrganizationId, tenant_id: defaultTenantId }],
      total: 1,
      customFieldDefinitions: {
        index: colorDefinitionIndex(),
        entityIds: ['example.todo'],
        tenantId: defaultTenantId,
        organizationIds: [defaultOrganizationId],
      },
    })

    const res = await cfRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(loadIndexMock).not.toHaveBeenCalled()
    expect(body.items[0].customValues).toEqual({ color: 'blue' })
  })

  it('falls back to loading definitions when the engine index does not cover the scope', async () => {
    const loadIndexMock = loadCustomFieldDefinitionIndex as unknown as jest.Mock
    loadIndexMock.mockResolvedValueOnce(colorDefinitionIndex())
    const cfRoute = makeDecoratedRoute()
    queryEngine.query.mockResolvedValueOnce({
      items: [{ id: 'id-1', title: 'A', cf_color: 'blue', organization_id: defaultOrganizationId, tenant_id: defaultTenantId }],
      total: 1,
      customFieldDefinitions: {
        index: new Map(),
        entityIds: ['example.todo'],
        tenantId: defaultTenantId,
        organizationIds: ['some-other-org'],
      },
    })

    const res = await cfRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    expect(loadIndexMock).toHaveBeenCalledTimes(1)
  })

  it('decorates org-scoped custom fields when list.fields omits organization_id and strips scope-only columns from response', async () => {
    const cfRoute = makeDecoratedRoute()
    const orgScopedIndex = new Map([
      ['style_code', [{
        key: 'style_code',
        label: 'Style Code',
        kind: 'text',
        multi: false,
        dictionaryId: null,
        organizationId: defaultOrganizationId,
        tenantId: defaultTenantId,
        priority: 0,
        updatedAt: 0,
      }]],
    ])
    queryEngine.query.mockResolvedValueOnce({
      items: [{
        id: 'id-1',
        title: 'A',
        cf_style_code: 'STYLE-1',
        organization_id: defaultOrganizationId,
        tenant_id: defaultTenantId,
      }],
      total: 1,
      customFieldDefinitions: {
        index: orgScopedIndex,
        entityIds: ['example.todo'],
        tenantId: defaultTenantId,
        organizationIds: [defaultOrganizationId],
      },
    })

    const res = await cfRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.fields).toEqual(expect.arrayContaining(['id', 'title', 'organization_id', 'tenant_id']))
    const body = await res.json()
    expect(body.items[0].customValues).toEqual({ style_code: 'STYLE-1' })
    expect(body.items[0].customFields).toEqual([
      expect.objectContaining({ key: 'style_code', value: 'STYLE-1', label: 'Style Code' }),
    ])
    expect('organization_id' in body.items[0]).toBe(false)
    expect('tenant_id' in body.items[0]).toBe(false)
  })

  it('uses each record organization_id for org-scoped custom field decoration across multi-org rows', async () => {
    const cfRoute = makeDecoratedRoute()
    const otherOrgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const multiOrgIndex = new Map([
      ['style_code', [
        {
          key: 'style_code',
          label: 'Org A Style',
          kind: 'text',
          multi: false,
          dictionaryId: null,
          organizationId: defaultOrganizationId,
          tenantId: defaultTenantId,
          priority: 0,
          updatedAt: 0,
        },
        {
          key: 'style_code',
          label: 'Org B Style',
          kind: 'text',
          multi: false,
          dictionaryId: null,
          organizationId: otherOrgId,
          tenantId: defaultTenantId,
          priority: 0,
          updatedAt: 0,
        },
      ]],
    ])
    queryEngine.query.mockResolvedValueOnce({
      items: [
        { id: 'id-1', title: 'A', cf_style_code: 'S1', organization_id: defaultOrganizationId, tenant_id: defaultTenantId },
        { id: 'id-2', title: 'B', cf_style_code: 'S2', organization_id: otherOrgId, tenant_id: defaultTenantId },
      ],
      total: 2,
      customFieldDefinitions: {
        index: multiOrgIndex,
        entityIds: ['example.todo'],
        tenantId: defaultTenantId,
        organizationIds: [defaultOrganizationId],
      },
    })

    const res = await cfRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items[0].customFields).toEqual([expect.objectContaining({ key: 'style_code', label: 'Org A Style', value: 'S1' })])
    expect(body.items[1].customFields).toEqual([expect.objectContaining({ key: 'style_code', label: 'Org B Style', value: 'S2' })])
  })

  it('does not apply an org-scoped custom field definition to a record with explicit organization_id: null', async () => {
    const cfRoute = makeDecoratedRoute()
    const orgScopedIndex = new Map([
      ['style_code', [{
        key: 'style_code',
        label: 'Org Style',
        kind: 'text',
        multi: false,
        dictionaryId: null,
        organizationId: defaultOrganizationId,
        tenantId: defaultTenantId,
        priority: 0,
        updatedAt: 0,
      }]],
    ])
    queryEngine.query.mockResolvedValueOnce({
      items: [
        { id: 'id-1', title: 'Tenant-wide', cf_style_code: 'S1', organization_id: null, tenant_id: defaultTenantId },
      ],
      total: 1,
      customFieldDefinitions: {
        index: orgScopedIndex,
        entityIds: ['example.todo'],
        tenantId: defaultTenantId,
        organizationIds: [defaultOrganizationId],
      },
    })

    const res = await cfRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items[0].customValues).toBeNull()
    expect(body.items[0].customFields).toEqual([])
  })

  it('GET applies ids query filter in query engine path', async () => {
    const idA = '550e8400-e29b-41d4-a716-446655440001'
    const idB = '550e8400-e29b-41d4-a716-446655440002'
    await route.GET(new Request(`http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc&ids=${idA},${idB}`))

    expect(queryEngine.query).toHaveBeenCalled()
    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.filters).toEqual({
      id: { $in: [idA, idB] },
    })
  })

  describe('v2 advanced filter trees on routes without their own merge', () => {
    const v2Params = () => new URLSearchParams({
      'filter[v]': '2',
      'filter[root][combinator]': 'and',
      'filter[root][children][0][type]': 'rule',
      'filter[root][children][0][field]': 'title',
      'filter[root][children][0][op]': 'is',
      'filter[root][children][0][value]': 'A',
    })

    it('GET query engine path AND-combines the v2 tree with buildFilters', async () => {
      const treeRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema.passthrough(),
          entityId: 'example.todo',
          fields: ['id', 'title', 'member_id'],
          buildFilters: () => ({ member_id: 'member-1' }),
        },
      })

      const response = await treeRoute.GET(new Request(`http://x/api/example/todos?${v2Params()}`))

      expect(response.status).toBe(200)
      expect(queryEngine.query.mock.calls.at(-1)?.[1]?.filters).toEqual({
        $and: [{ member_id: 'member-1' }, { title: { $eq: 'A' } }],
      })
    })

    it('GET ORM fallback AND-combines the v2 tree with buildFilters', async () => {
      const repository = em.getRepository(Todo)
      const find = jest.fn(repository.find)
      em.getMetadata.mockReturnValueOnce({
        find: () => ({
          properties: {
            title: { fieldNames: ['title'] },
            member: { fieldNames: ['member_id'] },
          },
        }),
      })
      const getRepository = jest.spyOn(em, 'getRepository').mockReturnValueOnce({ ...repository, find })
      try {
        const treeRoute = makeCrudRoute({
          metadata: { GET: { requireAuth: true } },
          orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
          list: {
            schema: querySchema.passthrough(),
            fields: ['id', 'title'],
            buildFilters: () => ({ member_id: 'member-1' }),
          },
        })

        const response = await treeRoute.GET(new Request(`http://x/api/example/todos?${v2Params()}`))

        expect(response.status).toBe(200)
        expect(find).toHaveBeenCalledWith(expect.objectContaining({
          tenantId: defaultTenantId,
          organizationId: defaultOrganizationId,
          $and: [{ member: 'member-1' }, { title: { $eq: 'A' } }],
        }))
      } finally {
        getRepository.mockRestore()
      }
    })
  })

  describe('advanced filters preserve buildFilters security predicates (#9016)', () => {
    const nilId = '00000000-0000-0000-0000-000000000000'
    const rows = [
      { id: 'allowed-1', member_id: 'member-1', title: 'A' },
      { id: 'allowed-2', member_id: 'member-2', title: 'B' },
      { id: 'forbidden', member_id: 'outsider', title: 'A' },
    ]

    const matches = (row: Record<string, unknown>, filters: ReturnType<typeof normalizeFilters>) => {
      const matchesLeaf = (filter: (typeof filters)[number]) => {
        const value = row[filter.field]
        if (filter.op === 'eq') return value === filter.value
        if (filter.op === 'ne') return value !== null && value !== filter.value
        if (filter.op === 'exists') return (value !== null && value !== undefined) === filter.value
        throw new Error('[internal] Unexpected filter operator in security regression')
      }
      const groups = new Map<string, typeof filters>()
      for (const filter of filters) {
        if (!filter.orGroup) continue
        const group = groups.get(filter.orGroup) ?? []
        group.push(filter)
        groups.set(filter.orGroup, group)
      }
      return filters.filter((filter) => !filter.orGroup).every(matchesLeaf)
        && (groups.size === 0 || [...groups.values()].some((group) => group.every(matchesLeaf)))
    }

    it.each([
      { name: 'member equality', server: { member_id: 'member-1' }, field: 'member_id', op: 'is_not_empty', expected: ['allowed-1'] },
      { name: 'member operator', server: { member_id: { $eq: 'member-1' } }, field: 'member_id', op: 'is_not', value: 'nobody', expected: ['allowed-1'] },
      { name: 'deny-all id', server: { id: nilId }, field: 'id', op: 'is_not_empty', expected: [] },
      { name: 'deny-all id operator', server: { id: { $eq: nilId } }, field: 'id', op: 'is_not', value: nilId, expected: [] },
      { name: 'conflicting member', server: { member_id: 'member-1' }, field: 'member_id', op: 'is', value: 'outsider', expected: [] },
      { name: 'non-overlapping filter', server: { member_id: 'member-1' }, field: 'title', op: 'is', value: 'A', expected: ['allowed-1'] },
      { name: 'client OR against direct member', server: { member_id: 'member-1' }, field: 'member_id', op: 'is_not_empty', or: true, expected: ['allowed-1'] },
      { name: 'overlapping OR cross product', server: { $or: [{ member_id: 'member-1' }, { member_id: 'member-2' }] }, field: 'member_id', op: 'is_not_empty', or: true, expected: ['allowed-1', 'allowed-2'] },
    ])('GET intersects $name with client predicates through query normalization', async (scenario) => {
      const secureRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema.passthrough(),
          entityId: 'example.todo',
          fields: ['id', 'title', 'member_id'],
          buildFilters: () => scenario.server,
        },
      })
      queryEngine.query.mockImplementationOnce(async (_entityId: string, options: QueryOptions) => {
        expect(options.tenantId).toBe(defaultTenantId)
        const filters = normalizeFilters(options.filters)
        expect(filters.length).toBeGreaterThan(0)
        const items = rows.filter((row) => matches(row, filters)).map((row) => ({
          ...row, is_done: false, organization_id: defaultOrganizationId, tenant_id: defaultTenantId,
        }))
        return { items, total: items.length }
      })
      const params = new URLSearchParams({
        'filter[conditions][0][field]': scenario.field,
        'filter[conditions][0][op]': scenario.op,
      })
      if (scenario.value) params.set('filter[conditions][0][value]', scenario.value)
      if (scenario.or) {
        params.set('filter[logic]', 'or')
        params.set('filter[conditions][1][field]', 'member_id')
        params.set('filter[conditions][1][op]', 'is')
        params.set('filter[conditions][1][value]', 'outsider')
      }
      const response = await secureRoute.GET(new Request(`http://x/api/example/todos?${params}`))
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.items.map((item: { id: string }) => item.id)).toEqual(scenario.expected)
      expect(body.total).toBe(scenario.expected.length)
    })
  })

  describe('repeated legacy AND fields (#10397)', () => {
    it.each([false, true])('GET retains contradictory predicates (reversed: %s)', async (reversed) => {
      const route = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema.passthrough(),
          entityId: 'example.todo',
          fields: ['id', 'title', 'is_done'],
          buildFilters: () => ({ member_id: 'member-1' }),
        },
      })
      queryEngine.query.mockImplementationOnce(async (_entityId: string, options: QueryOptions) => {
        expect(options.tenantId).toBe(defaultTenantId)
        const filters = normalizeFilters(options.filters)
        expect(filters).toEqual(expect.arrayContaining([
          { field: 'member_id', op: 'eq', value: 'member-1' },
          { field: 'is_done', op: 'eq', value: true },
          { field: 'is_done', op: 'eq', value: false },
        ]))
        const rows = [
          { id: 'done', title: 'A', is_done: true, member_id: 'member-1' },
          { id: 'pending', title: 'B', is_done: false, member_id: 'member-1' },
        ]
        const items = rows.filter((row) => filters.every((filter) => (
          filter.op === 'eq' && row[filter.field as keyof typeof row] === filter.value
        )))
        return { items, total: items.length }
      })
      const params = new URLSearchParams({ 'filter[logic]': 'and' })
      const operators = reversed ? ['is_false', 'is_true'] : ['is_true', 'is_false']
      operators.forEach((operator, index) => {
        params.set(`filter[conditions][${index}][field]`, 'is_done')
        params.set(`filter[conditions][${index}][op]`, operator)
      })
      const response = await route.GET(new Request(`http://x/api/example/todos?${params}`))
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.items).toEqual([])
      expect(body.total).toBe(0)
    })
  })

  describe('list schema with type-changing transforms', () => {
    const makeTransformRoute = () => {
      const seen: Array<Record<string, unknown>> = []
      const transformRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema.extend({
            onlyOpen: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
          }),
          entityId: 'example.todo',
          fields: ['id', 'title'],
          buildFilters: (query) => {
            seen.push({ ...(query as Record<string, unknown>) })
            return {} as any
          },
        },
      })
      return { transformRoute, seen }
    }

    it('parses the query once when no interceptor rewrites it', async () => {
      const { transformRoute, seen } = makeTransformRoute()

      const response = await transformRoute.GET(new Request('http://x/api/example/todos?onlyOpen=true'))

      expect(response.status).toBe(200)
      expect(seen.at(-1)).toEqual(expect.objectContaining({ onlyOpen: true, page: 1, pageSize: 50 }))
    })

    it('still validates a query an interceptor rewrote', async () => {
      registerApiInterceptors([{
        moduleId: 'example',
        interceptors: [{
          id: 'example.force-page-size',
          targetRoute: 'example/todos',
          methods: ['GET'],
          async before() {
            return { ok: true, query: { pageSize: '5' } }
          },
        }],
      }])
      const { transformRoute, seen } = makeTransformRoute()

      const response = await transformRoute.GET(new Request('http://x/api/example/todos'))

      expect(response.status).toBe(200)
      expect(seen.at(-1)).toEqual(expect.objectContaining({ pageSize: 5 }))
    })

    function makeStatusRoute(mutate: (status: unknown[]) => void) {
      registerApiInterceptors([{
        moduleId: 'example',
        interceptors: [{
          id: 'example.mutate-status-in-place',
          targetRoute: 'example/todos',
          methods: ['GET'],
          async before(request: { query?: Record<string, unknown> }) {
            const status = request.query?.status
            if (Array.isArray(status)) mutate(status)
            return { ok: true }
          },
        }],
      }])
      const seen: Array<Record<string, unknown>> = []
      const statusRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema.extend({ status: z.array(z.enum(['open', 'done'])).optional() }),
          entityId: 'example.todo',
          fields: ['id', 'title'],
          buildFilters: (query) => {
            seen.push({ ...(query as Record<string, unknown>) })
            return {} as any
          },
        },
      })
      return { statusRoute, seen }
    }

    it('rejects an invalid nested value an interceptor writes in place', async () => {
      const { statusRoute, seen } = makeStatusRoute((status) => { status.push('bogus') })

      const response = await statusRoute.GET(new Request('http://x/api/example/todos?status=open&status=done'))

      expect(response.status).toBe(400)
      expect(seen).toEqual([])
    })

    it('applies a valid nested value an interceptor writes in place', async () => {
      const { statusRoute, seen } = makeStatusRoute((status) => { status.splice(0, status.length, 'done') })

      const response = await statusRoute.GET(new Request('http://x/api/example/todos?status=open&status=done'))

      expect(response.status).toBe(200)
      expect(seen.at(-1)).toEqual(expect.objectContaining({ status: ['done'] }))
    })
  })

  describe('repeated query parameters (#5548)', () => {
    const makeFilterRoute = () => {
      const seen: { status?: string | string[]; search?: string | string[] }[] = []
      const route = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema.extend({
            status: z.union([z.string(), z.array(z.string())]).optional(),
            search: z.string().optional(),
          }),
          entityId: 'example.todo',
          fields: ['id', 'title'],
          buildFilters: (query) => {
            seen.push({ status: (query as any).status, search: (query as any).search })
            return {} as any
          },
        },
      })
      return { route, seen }
    }

    it('hands the list schema every value of a repeated key', async () => {
      const { route, seen } = makeFilterRoute()
      await route.GET(new Request('http://x/api/example/todos?status=win&status=loose'))
      expect(seen.at(-1)?.status).toEqual(['win', 'loose'])
    })

    it('still hands a plain string to a key that occurs once', async () => {
      const { route, seen } = makeFilterRoute()
      await route.GET(new Request('http://x/api/example/todos?status=win'))
      expect(seen.at(-1)?.status).toBe('win')
    })

    it('leaves a comma-bearing scalar untouched so free-text filters survive', async () => {
      const { route, seen } = makeFilterRoute()
      await route.GET(new Request(`http://x/api/example/todos?search=${encodeURIComponent('Smith, John')}&status=win`))
      expect(seen.at(-1)?.search).toBe('Smith, John')
      expect(seen.at(-1)?.status).toBe('win')
    })

    it('rejects a repeated occurrence of a single-valued param with 400 instead of silently keeping one value', async () => {
      const { route, seen } = makeFilterRoute()
      const res = await route.GET(new Request('http://x/api/example/todos?search=Smith&search=John'))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('Invalid input')
      expect(
        (body.details as { path: (string | number)[] }[]).some((issue) => issue.path.includes('search')),
      ).toBe(true)
      expect(seen).toHaveLength(0)
    })

    it('resolves each ordering of the same repeated filter to the values that ordering sent', async () => {
      const { route, seen } = makeFilterRoute()
      await route.GET(new Request('http://x/api/example/todos?status=win&status=loose'))
      await route.GET(new Request('http://x/api/example/todos?status=loose&status=win'))
      expect(seen.at(-2)?.status).toEqual(['win', 'loose'])
      expect(seen.at(-1)?.status).toEqual(['loose', 'win'])
    })

    it('keeps a repeated ids filter instead of dropping it entirely', async () => {
      const idA = '550e8400-e29b-41d4-a716-446655440001'
      const idB = '550e8400-e29b-41d4-a716-446655440002'
      await route.GET(new Request(`http://x/api/example/todos?ids=${idA}&ids=${idB}`))
      const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
      expect(queryArgs?.filters).toEqual({ id: { $in: [idA, idB] } })
    })
  })

  it('GET resolves a function-form list.fields projection per request (#2233)', async () => {
    const fieldsResolver = jest.fn((query: any) =>
      query?.id ? ['id', 'title', 'is_done', 'snapshot'] : ['id', 'title'],
    )
    const projectionRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema.extend({ id: z.string().optional() }),
        entityId: 'example.todo',
        fields: fieldsResolver,
        buildFilters: () => ({} as any),
      },
    })

    await projectionRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    const gridArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(gridArgs?.fields).toEqual(['id', 'title'])

    await projectionRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc&id=abc'))
    const detailArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(detailArgs?.fields).toEqual(['id', 'title', 'is_done', 'snapshot'])
    expect(fieldsResolver).toHaveBeenCalled()
  })

  function mockActivePriorityField() {
    const find = jest.fn(() => ({ properties: { title: { fieldNames: ['title'] } } }))
    em.getMetadata.mockReturnValueOnce({ find })
    jest.mocked(loadCustomFieldDefinitionIndex).mockResolvedValueOnce(new Map([
      ['priority', [{ key: 'priority', label: 'Priority', kind: 'text', multi: false, priority: 0, updatedAt: 0 }]],
    ]))
    return find
  }

  it('GET normalizes registered custom field sort selectors for the query engine path', async () => {
    mockActivePriorityField()
    await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=cf_priority&sortDir=desc'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([{ field: 'cf:priority', dir: 'desc' }])
    expect(queryArgs?.authorizedCustomFields).toEqual({ 'example.todo': ['priority'] })
    expect(loadCustomFieldDefinitionIndex).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: defaultTenantId, organizationIds: [defaultOrganizationId], entityIds: 'example.todo',
    }))
  })

  it('GET preserves legacy membership filters for active custom fields on string-named ORM entities', async () => {
    const findMetadata = mockActivePriorityField()
    const findDefinitions = jest.fn(async () => ['priority', 'check', 'checkIn'].map((key) => ({ key, kind: 'text', entityId: 'example.todo' })))
    const filterEntityManager = { find: findDefinitions } as unknown as Parameters<typeof buildCustomFieldFiltersFromQuery>[0]['em']
    const legacyRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: 'Todo' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema.passthrough(),
        entityId: 'example.todo',
        fields: ['id', 'title'],
        buildFilters: (query, ctx) => buildCustomFieldFiltersFromQuery({
          query, em: filterEntityManager, entityId: 'example.todo', tenantId: defaultTenantId,
          allowsField: ctx.listFieldPolicy?.allows,
        }),
      },
    })

    const allowed = await legacyRoute.GET(new Request('http://x/api/example/todos?cf_priorityIn=standard,high'))
    expect(allowed.status).toBe(200)
    expect(findMetadata).toHaveBeenCalledWith('Todo')
    expect(queryEngine.query.mock.calls.at(-1)?.[1]).toMatchObject({
      authorizedCustomFields: { 'example.todo': ['priority'] },
      filters: { 'cf:priority': { $in: ['standard', 'high'] } },
    })

    const registerMatchingFields = (keys: string[]) => {
      em.getMetadata.mockReturnValueOnce({ find: findMetadata })
      jest.mocked(loadCustomFieldDefinitionIndex).mockResolvedValueOnce(new Map(keys.map((key) => [
        key, [{ key, label: key, kind: 'text', multi: false, priority: 0, updatedAt: 0 }],
      ])))
    }

    registerMatchingFields(['checkIn'])
    const exact = await legacyRoute.GET(new Request('http://x/api/example/todos?cf_checkIn=verified'))
    expect(exact.status).toBe(200)
    expect(queryEngine.query.mock.calls.at(-1)?.[1]).toMatchObject({
      authorizedCustomFields: { 'example.todo': ['checkIn'] },
      filters: { 'cf:checkIn': 'verified' },
    })

    registerMatchingFields(['check', 'checkIn'])
    const ambiguous = await legacyRoute.GET(new Request('http://x/api/example/todos?cf_checkIn=verified,pending'))
    expect(ambiguous.status).toBe(200)
    expect(queryEngine.query.mock.calls.at(-1)?.[1]).toMatchObject({
      authorizedCustomFields: { 'example.todo': ['check', 'checkIn'] },
      filters: { 'cf:check': { $in: ['verified', 'pending'] } },
    })

    mockActivePriorityField()
    const denied = await legacyRoute.GET(new Request('http://x/api/example/todos?cf_retiredIn=standard,high'))
    expect(denied.status).toBe(400)
    expect(findDefinitions).toHaveBeenCalledTimes(3)
  })

  it('GET falls back to default sorting when it cannot identify active custom fields', async () => {
    em.getMetadata.mockReturnValueOnce(undefined)
    await route.GET(new Request('http://x/api/example/todos?sortField=cf_priority&sortDir=desc'))

    expect(queryEngine.query.mock.calls.at(-1)?.[1]?.sort).toEqual([{ field: 'id', dir: 'asc' }])
    expect(loadCustomFieldDefinitionIndex).not.toHaveBeenCalled()
  })

  // Routes that delegate the fallback order to `list.defaultSort` leave `sortField`
  // optional; a zod `.default()` would make every request look explicitly sorted.
  const sortableQuerySchema = z.object({
    page: z.coerce.number().default(1),
    pageSize: z.coerce.number().default(50),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })

  const makeSortedRoute = (list?: Partial<Parameters<typeof makeCrudRoute>[0]['list']>) => makeCrudRoute({
    metadata: { GET: { requireAuth: true } },
    orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
    indexer: { entityType: 'example.todo' },
    list: {
      schema: sortableQuerySchema,
      entityId: 'example.todo',
      fields: ['id', 'title'],
      sortFieldMap: { id: 'id', title: 'title', lineNumber: 'line_number' },
      buildFilters: () => ({} as any),
      disableListCache: true,
      ...list,
    } as any,
  })

  it.each(['secret_column', 'toString', 'constructor', '__proto__'])(
    'GET ignores unmapped ordinary sort field %s when a map is configured',
    async (sortField) => {
      const response = await makeSortedRoute({ defaultSort: { field: 'lineNumber', dir: 'asc' } }).GET(
        new Request(`http://x/api/example/todos?sortField=${sortField}&sortDir=desc`),
      )

      expect(response.status).toBe(200)
      expect(queryEngine.query.mock.calls.at(-1)?.[1]?.sort).toEqual([
        { field: 'line_number', dir: 'asc' },
      ])
    },
  )

  it('GET uses an explicitly admitted sort field when no map is configured', async () => {
    await makeSortedRoute({ sortFieldMap: undefined, advancedFilterFields: ['created_at'] }).GET(
      new Request('http://x/api/example/todos?sortField=created_at&sortDir=desc'),
    )

    expect(queryEngine.query.mock.calls.at(-1)?.[1]?.sort).toEqual([
      { field: 'created_at', dir: 'desc' },
    ])
  })

  it('GET falls back to the default sort for an unprojected column', async () => {
    await makeSortedRoute({ sortFieldMap: undefined }).GET(
      new Request('http://x/api/example/todos?sortField=internal_note'),
    )

    expect(queryEngine.query.mock.calls.at(-1)?.[1]?.sort).toEqual([{ field: 'id', dir: 'asc' }])
  })

  it.each([undefined, 'example.todo'])('GET checks the route projection before filtering %s', async (entityId) => {
    const projectedRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
      list: { schema: sortableQuerySchema.passthrough(), entityId, fields: ['id', 'title'] },
    })
    const params = new URLSearchParams({
      'filter[conditions][0][field]': 'internal_note',
      'filter[conditions][0][op]': 'is',
      'filter[conditions][0][value]': 'sample',
    })
    const denied = await projectedRoute.GET(new Request(`http://x/api/example/todos?${params}`))
    expect(denied.status).toBe(400)
    expect(await denied.json()).toMatchObject({ code: 'CRUD_FILTER_FIELD_UNAVAILABLE' })
    expect(queryEngine.query).not.toHaveBeenCalled()

    params.set('filter[conditions][0][field]', 'title')
    const allowed = await projectedRoute.GET(new Request(`http://x/api/example/todos?${params}`))
    expect(allowed.status).toBe(200)
  })

  it('GET compares and sorts the declared field when query selectors use a public alias', async () => {
    const projectedRoute = makeSortedRoute({
      schema: sortableQuerySchema.passthrough(),
      sortFieldMap: undefined,
      fields: ['id', 'display_name'],
    })
    const params = new URLSearchParams({
      'filter[conditions][0][field]': 'displayName',
      'filter[conditions][0][op]': 'is',
      'filter[conditions][0][value]': 'Kyle',
      sortField: 'DISPLAY_NAME',
    })
    const result = await projectedRoute.GET(new Request(`http://x/api/example/todos?${params}`))

    expect(result.status).toBe(200)
    expect(queryEngine.query.mock.calls.at(-1)?.[1]).toMatchObject({
      filters: { display_name: { $eq: 'Kyle' } },
      sort: [{ field: 'display_name', dir: 'asc' }],
    })
  })

  it('GET sends authorized custom filters to the engine and refuses unregistered keys', async () => {
    const customRoute = makeSortedRoute({ schema: sortableQuerySchema.passthrough() })
    const params = new URLSearchParams({
      'filter[conditions][0][field]': 'cf:priority',
      'filter[conditions][0][op]': 'is',
      'filter[conditions][0][value]': 'standard',
    })
    mockActivePriorityField()
    const allowed = await customRoute.GET(new Request(`http://x/api/example/todos?${params}`))
    expect(allowed.status).toBe(200)
    expect(queryEngine.query.mock.calls.at(-1)?.[1]).toMatchObject({
      authorizedCustomFields: { 'example.todo': ['priority'] },
      filters: { 'cf:priority': { $eq: 'standard' } },
    })

    mockActivePriorityField()
    params.set('filter[conditions][0][field]', 'cf:legacy_internal_slot')
    const refused = await customRoute.GET(new Request(`http://x/api/example/todos?${params}`))
    expect(refused.status).toBe(400)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
  })

  it('GET forwards fallback columns only for the sort key configured with them', async () => {
    const sortedRoute = makeSortedRoute({
      sortFieldMap: {
        documentDate: { field: 'placed_at', fallbackFields: ['valid_until', 'created_at'] },
        createdAt: 'created_at',
      },
    })

    await sortedRoute.GET(new Request('http://x/api/example/todos?sortField=documentDate&sortDir=desc'))
    expect(queryEngine.query.mock.calls.at(-1)?.[1]?.sort).toEqual([
      { field: 'placed_at', fallbackFields: ['valid_until', 'created_at'], dir: 'desc' },
    ])

    await sortedRoute.GET(new Request('http://x/api/example/todos?sortField=createdAt'))
    expect(queryEngine.query.mock.calls.at(-1)?.[1]?.sort).toEqual([{ field: 'created_at', dir: 'asc' }])
  })

  it('GET forwards list.decryptEncryptedFields=false to the query engine (#5430)', async () => {
    await makeSortedRoute({ decryptEncryptedFields: false }).GET(
      new Request('http://x/api/example/todos?page=1&pageSize=10'),
    )

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.decryptEncryptedFields).toBe(false)
  })

  it('GET leaves decryptEncryptedFields unset when the list does not opt out', async () => {
    await makeSortedRoute().GET(new Request('http://x/api/example/todos?page=1&pageSize=10'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.decryptEncryptedFields).toBeUndefined()
  })

  it('GET falls back to sorting by id when no default sort is configured', async () => {
    await makeSortedRoute().GET(new Request('http://x/api/example/todos?page=1&pageSize=10'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([{ field: 'id', dir: 'asc' }])
  })

  it('GET applies list.defaultSort through sortFieldMap when the request omits a sort', async () => {
    const sortedRoute = makeSortedRoute({
      defaultSort: { field: 'lineNumber', dir: 'asc' },
      tiebreakSortField: 'id',
    })

    await sortedRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([
      { field: 'line_number', dir: 'asc' },
      { field: 'id', dir: 'asc' },
    ])
  })

  it('GET honours an explicit sort over list.defaultSort and keeps the tiebreak', async () => {
    const sortedRoute = makeSortedRoute({
      defaultSort: { field: 'lineNumber', dir: 'asc' },
      tiebreakSortField: 'id',
    })

    await sortedRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=title&sortDir=desc'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([
      { field: 'title', dir: 'desc' },
      { field: 'id', dir: 'asc' },
    ])
  })

  it('GET keeps an explicit sort ascending by default even when list.defaultSort is descending', async () => {
    const sortedRoute = makeSortedRoute({ defaultSort: { field: 'title', dir: 'desc' } })

    await sortedRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([{ field: 'id', dir: 'asc' }])
  })

  it('GET treats a blank sortField as absent and falls back to list.defaultSort', async () => {
    const sortedRoute = makeSortedRoute({
      defaultSort: { field: 'lineNumber', dir: 'asc' },
      tiebreakSortField: 'id',
    })

    await sortedRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField='))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([
      { field: 'line_number', dir: 'asc' },
      { field: 'id', dir: 'asc' },
    ])
  })

  it('GET keeps falling back to id for a blank sortField when no default is configured', async () => {
    await makeSortedRoute().GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=&sortDir=desc'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([{ field: 'id', dir: 'desc' }])
  })

  it('GET does not duplicate the tiebreak when it matches the primary sort', async () => {
    const sortedRoute = makeSortedRoute({ tiebreakSortField: 'id' })

    await sortedRoute.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=desc'))

    const queryArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(queryArgs?.sort).toEqual([{ field: 'id', dir: 'desc' }])
  })

  it('GET intersects ids with existing buildFilters id constraint', async () => {
    const routeWithIdFilter = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema.extend({ id: z.string().optional() }),
        entityId: 'example.todo',
        fields: ['id', 'title'],
        buildFilters: (query) => query.id ? ({ id: { $eq: query.id } } as any) : ({} as any),
      },
    })
    const selected = '550e8400-e29b-41d4-a716-446655440001'
    const other = '550e8400-e29b-41d4-a716-446655440002'

    await routeWithIdFilter.GET(new Request(`http://x/api/example/todos?id=${selected}&ids=${selected},${other}`))
    const matchingArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(matchingArgs?.filters).toEqual({
      id: { $in: [selected] },
    })

    await routeWithIdFilter.GET(new Request(`http://x/api/example/todos?id=${selected}&ids=${other}`))
    const missingArgs = queryEngine.query.mock.calls.at(-1)?.[1]
    expect(missingArgs?.filters).toEqual({
      id: { $in: [] },
    })
  })

  it('GET applies ids query filter in ORM fallback path', async () => {
    const fallbackRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      list: {
        schema: querySchema,
        buildFilters: () => ({} as any),
      },
    })

    const first = em.create(Todo, { title: 'One', organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tenantId: '123e4567-e89b-12d3-a456-426614174000' }) as Rec
    first.id = '550e8400-e29b-41d4-a716-446655440010'
    await em.persist(first).flush()
    const second = em.create(Todo, { title: 'Two', organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tenantId: '123e4567-e89b-12d3-a456-426614174000' }) as Rec
    second.id = '550e8400-e29b-41d4-a716-446655440011'
    await em.persist(second).flush()

    const res = await fallbackRoute.GET(new Request(`http://x/api/example/todos?ids=${first.id}`))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]?.id).toBe(first.id)
  })

  it('GET ORM fallback translates column names inside logical filters', async () => {
    const repository = em.getRepository(Todo)
    const find = jest.fn(repository.find)
    em.getMetadata.mockReturnValueOnce({
      find: () => ({
        properties: {
          isDone: { fieldNames: ['is_done'] },
          member: { fieldNames: ['member_id'] },
        },
      }),
    })
    const getRepository = jest.spyOn(em, 'getRepository').mockReturnValueOnce({ ...repository, find })
    try {
      const route = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        list: {
          schema: querySchema.passthrough(),
          fields: ['id', 'is_done'],
          buildFilters: () => ({
            $or: [{ member_id: 'first' }, { $not: { member_id: 'second' } }],
          }),
        },
      })
      const params = new URLSearchParams({
        'filter[conditions][0][field]': 'is_done',
        'filter[conditions][0][op]': 'is',
        'filter[conditions][0][value]': 'true',
      })

      const response = await route.GET(new Request(`http://x/api/example/todos?${params}`))

      expect(response.status).toBe(200)
      expect(find).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: defaultTenantId,
        organizationId: defaultOrganizationId,
        $and: [
          { $or: [{ member: 'first' }, { $not: { member: 'second' } }] },
          { isDone: { $eq: 'true' } },
        ],
      }))
    } finally {
      getRepository.mockRestore()
    }
  })

  it('GET ORM fallback keeps automatic tenant/org scoping by default', async () => {
    const fallbackRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      list: {
        schema: querySchema,
        buildFilters: () => ({} as any),
      },
    })

    const mine = em.create(Todo, { title: 'Mine', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    mine.id = '550e8400-e29b-41d4-a716-446655440020'
    await em.persist(mine).flush()
    const other = em.create(Todo, { title: 'Other', organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', tenantId: defaultTenantId }) as Rec
    other.id = '550e8400-e29b-41d4-a716-446655440021'
    await em.persist(other).flush()

    const res = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(res.status).toBe(200)
    const body = await res.json()
    const ids = body.items.map((i: any) => i.id)
    expect(ids).toContain(mine.id)
    expect(ids).not.toContain(other.id)
  })

  it('GET ORM fallback skips automatic scoping when omitAutomaticTenantOrgScope is set', async () => {
    const fallbackRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      list: {
        schema: querySchema,
        buildFilters: () => ({} as any),
        omitAutomaticTenantOrgScope: true,
      },
    })

    const mine = em.create(Todo, { title: 'Mine', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    mine.id = '550e8400-e29b-41d4-a716-446655440030'
    await em.persist(mine).flush()
    const otherOrg = em.create(Todo, { title: 'OtherOrg', organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', tenantId: defaultTenantId }) as Rec
    otherOrg.id = '550e8400-e29b-41d4-a716-446655440031'
    await em.persist(otherOrg).flush()
    const otherTenant = em.create(Todo, { title: 'OtherTenant', organizationId: defaultOrganizationId, tenantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }) as Rec
    otherTenant.id = '550e8400-e29b-41d4-a716-446655440032'
    await em.persist(otherTenant).flush()

    const res = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
    expect(res.status).toBe(200)
    const body = await res.json()
    const ids = body.items.map((i: any) => i.id)
    // With the flag, buildFilters returns {} and auto-scope is suppressed —
    // so rows from other orgs/tenants are reachable. Callers are expected to
    // encode full visibility in buildFilters themselves.
    expect(ids).toContain(mine.id)
    expect(ids).toContain(otherOrg.id)
    expect(ids).toContain(otherTenant.id)
  })

  it('GET ORM fallback still applies buildFilters scope on a full export when omitAutomaticTenantOrgScope is set', async () => {
    // Regression test for #7806 — the ORM-fallback counterpart of the query-engine
    // case covered elsewhere in this file: a full export must not drop the route's
    // own scope just because it owns visibility itself via omitAutomaticTenantOrgScope.
    const scopedBuildFilters = jest.fn((_query: z.infer<typeof querySchema>, ctx: CrudCtx) => ({
      organizationId: ctx.auth?.orgId ?? null,
    }))
    const fallbackRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      list: {
        schema: querySchema,
        omitAutomaticTenantOrgScope: true,
        buildFilters: scopedBuildFilters,
      },
    })

    const mine = em.create(Todo, { title: 'Mine', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    mine.id = '550e8400-e29b-41d4-a716-446655440033'
    await em.persist(mine).flush()
    const other = em.create(Todo, { title: 'Other', organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', tenantId: defaultTenantId }) as Rec
    other.id = '550e8400-e29b-41d4-a716-446655440034'
    await em.persist(other).flush()

    const res = await fallbackRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
    expect(res.status).toBe(200)

    expect(scopedBuildFilters).toHaveBeenCalledWith({}, expect.objectContaining({
      auth: expect.objectContaining({ orgId: defaultOrganizationId }),
    }))
    const text = await res.text()
    expect(text).toContain(mine.id)
    expect(text).not.toContain(other.id)
  })

  it('GET resolves function-form CSV headers and rows per request', async () => {
    // Regression coverage for the additive `(query, ctx)` form of `ListConfig.csv`.
    // A route whose export columns depend on per-request discovery (custom-field keys,
    // for example) must resolve them from the request context, never from module-level
    // state that the previous request left behind.
    const perRequestColumns = new WeakMap<object, string>()
    const dynamicCsvRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema,
        entityId: 'example.todo',
        fields: ['id', 'title', 'is_done'],
        sortFieldMap: { id: 'id' },
        buildFilters: () => ({} as any),
        transformItem: (item: any) => ({ id: item.id, title: item.title }),
        allowCsv: true,
        csv: {
          headers: (_query, ctx) => ['id', perRequestColumns.get(ctx) ?? 'fallback'],
          row: (item: any, ctx) => [item.id, `${perRequestColumns.get(ctx) ?? 'fallback'}:${item.title}`],
          filename: 'dynamic.csv',
        },
      },
      hooks: {
        beforeList: (_query, ctx) => {
          const column = new URL(ctx.request!.url).searchParams.get('column')
          perRequestColumns.set(ctx, column ?? 'fallback')
        },
      },
    })

    const first = await dynamicCsvRoute.GET(new Request('http://x/api/example/todos?format=csv&column=alpha'))
    const second = await dynamicCsvRoute.GET(new Request('http://x/api/example/todos?format=csv&column=beta'))

    expect((await first.text()).split('\n')[0]).toBe('id,alpha')
    expect((await second.text()).split('\n')[0]).toBe('id,beta')
  })

  it('GET returns CSV when format=csv', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc&format=csv'))
    expect(res.headers.get('content-type')).toContain('text/csv')
    expect(res.headers.get('content-disposition')).toContain('todos.csv')
    const text = await res.text()
    expect(text.split('\n')[0]).toBe('id,title,is_done')
    expect(accessLogService.log).toHaveBeenCalledTimes(1)
  })

  it('GET returns JSON export when format=json', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?format=json'))
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('content-disposition')).toContain('todo.json')
    const text = await res.text()
    const parsed = JSON.parse(text)
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed[0]).toEqual({ id: 'id-1', title: 'A', is_done: '0' })
  })

  it('GET returns XML export when format=xml', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?format=xml'))
    expect(res.headers.get('content-type')).toContain('application/xml')
    expect(res.headers.get('content-disposition')).toContain('todo.xml')
    const text = await res.text()
    expect(text).toContain('<records>')
    expect(text).toContain('<id>id-1</id>')
    expect(text).toContain('<title>A</title>')
  })

  it('GET returns Markdown export when format=markdown', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?format=markdown'))
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(res.headers.get('content-disposition')).toContain('todo.md')
    const text = await res.text()
    const lines = text.split('\n')
    expect(lines[0]).toBe('| id | title | is_done |')
    expect(lines[2]).toContain('id-1')
  })

  it.each([
    ['customers:customer_address', false],
    ['sales:sales_document_address', false],
    ['sales:sales_order', true],
    ['sales:sales_quote', true],
  ] as const)('uses the owning custom-field storage for %s in full exports', async (entityId, includeCustomFields) => {
    const exportRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo },
      list: { schema: querySchema, entityId, fields: ['id', 'title'] },
    })
    queryEngine.query.mockImplementationOnce(async (_entityId: string, options: { includeCustomFields: boolean }) => ({
      items: [{
        id: 'id-1', title: 'Address', is_done: false, organization_id: defaultOrganizationId, tenant_id: defaultTenantId,
        ...(options.includeCustomFields ? { 'cf:instructions': 'ordinary custom field' } : {}),
      }],
      total: 1,
    }))
    const res = await exportRoute.GET(new Request('http://x/api/example/records?format=json&exportScope=full'))
    expect(res.status).toBe(200)
    expect(queryEngine.query).toHaveBeenLastCalledWith(entityId, expect.objectContaining({ includeCustomFields }))
    const body = await res.text()
    expect(body).toContain('Address')
    expect(body.includes('ordinary custom field')).toBe(includeCustomFields)
  })

  it.each(['page', 'full'] as const)('GET exports scoped custom-field columns through the %s CSV route', async (scope) => {
    const scopedRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
      list: {
        schema: querySchema,
        entityId: 'example.todo',
        fields: ['id', 'title'],
        transformItem: (item: Record<string, unknown>) => ({ ...item, page_view: 'rendered' }),
        decorateCustomFields: { entityIds: 'example.todo' },
      },
    })
    const definitionIndex = new Map([
      ['org_a_only', [{
        key: 'org_a_only', label: 'Org A Only', kind: 'text', multi: false,
        organizationId: defaultOrganizationId, tenantId: defaultTenantId, priority: 0, updatedAt: 0,
      }]],
    ])
    const items = [{
      id: 'id-1', title: 'Scoped record', is_done: false,
      organization_id: defaultOrganizationId, tenant_id: defaultTenantId, cf_org_a_only: 'visible value',
    }]
    queryEngine.query.mockResolvedValueOnce({
      items,
      total: 1,
      customFieldDefinitions: {
        index: definitionIndex,
        entityIds: ['example.todo'],
        tenantId: defaultTenantId,
        organizationIds: [defaultOrganizationId],
      },
    })

    const response = await scopedRoute.GET(new Request(`http://x/api/example/todos?format=csv&exportScope=${scope}`))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/csv')
    expect(response.headers.get('content-disposition')).toContain(scope === 'full' ? 'todo_full.csv' : 'todo.csv')
    expect(queryEngine.query).toHaveBeenLastCalledWith('example.todo', expect.objectContaining({
      includeCustomFields: true,
      organizationId: defaultOrganizationId,
      organizationIds: [defaultOrganizationId],
      tenantId: defaultTenantId,
    }))
    const csv = await response.text()
    const header = csv.split('\n')[0]
    expect(header).toContain('Org A Only')
    expect(header).not.toContain('Org B Only')
    expect(csv).toContain('visible value')
    expect(header.includes('Page View')).toBe(scope === 'page')
    expect(accessLogService.log).toHaveBeenCalledTimes(1)
  })

  it('GET returns full export when exportScope=full', async () => {
    const res = await route.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('content-disposition')).toContain('todo_full.json')
    const text = await res.text()
    const parsed = JSON.parse(text)
    expect(Array.isArray(parsed)).toBe(true)
    const row = parsed[0]
    expect(row).toMatchObject({
      Id: 'id-1',
      Title: 'A',
      'Is Done': false,
      'Organization Id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'Tenant Id': '123e4567-e89b-12d3-a456-426614174000',
    })
  })

  it('GET still applies buildFilters scope on a full export when omitAutomaticTenantOrgScope is set', async () => {
    // Regression test for #7806: a full export used to drop straight to `{}` as
    // baseFilters, skipping buildFilters entirely. For a route that owns its own
    // scope via omitAutomaticTenantOrgScope, neither the query engine nor the ORM
    // fallback add a tenant/org predicate of their own, so that leaked every
    // tenant's rows on `exportScope=full`.
    const scopedBuildFilters = jest.fn((_query: z.infer<typeof querySchema>, ctx: CrudCtx) => ({
      tenant_id: { $eq: ctx.auth?.tenantId ?? null },
    }))
    const scopedRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema,
        entityId: 'example.todo',
        fields: ['id', 'title', 'is_done'],
        sortFieldMap: { id: 'id' },
        omitAutomaticTenantOrgScope: true,
        buildFilters: scopedBuildFilters,
        transformItem: (item: Record<string, unknown>) => ({ id: item.id, title: item.title }),
      },
    })

    const res = await scopedRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
    expect(res.status).toBe(200)

    // buildFilters runs with an empty query — the caller's own UI filters are
    // dropped on a full export — but still receives the real ctx, so its scope
    // predicate (derived from ctx.auth.tenantId here) is preserved.
    expect(scopedBuildFilters).toHaveBeenCalledWith({}, expect.objectContaining({
      auth: expect.objectContaining({ tenantId: '123e4567-e89b-12d3-a456-426614174000' }),
    }))
    const lastQueryCall = queryEngine.query.mock.calls.at(-1)
    expect(lastQueryCall?.[1]?.filters).toEqual({ tenant_id: { $eq: '123e4567-e89b-12d3-a456-426614174000' } })
  })

  it('GET applies row-level buildFilters on a full export for ordinary routes (#9015)', async () => {
    const ownRowsOnly = jest.fn((_query: z.infer<typeof querySchema>, ctx: CrudCtx) => ({
      created_by: { $eq: ctx.auth?.sub ?? null },
    }))
    const ownRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema,
        entityId: 'example.todo',
        fields: ['id', 'title', 'is_done'],
        sortFieldMap: { id: 'id' },
        buildFilters: ownRowsOnly,
      },
    })

    const res = await ownRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full&title=ignored'))
    expect(res.status).toBe(200)
    expect(ownRowsOnly).toHaveBeenCalledTimes(1)
    expect(ownRowsOnly.mock.calls[0]?.[0]).not.toHaveProperty('title')
    const lastQueryCall = queryEngine.query.mock.calls.at(-1)
    expect(lastQueryCall?.[1]?.filters).toEqual({ created_by: { $eq: expect.anything() } })
  })

  it('validates client advanced selectors when a full export is rewritten and keeps the interceptor scope', async () => {
    registerApiInterceptors([{
      moduleId: 'example',
      interceptors: [{
        id: 'example.export-scope',
        targetRoute: 'example/todos',
        methods: ['GET'],
        async before(request) {
          return { ok: true, query: { ...request.query, ownRecords: true } }
        },
      }],
    }])
    const buildFilters = jest.fn((query: Record<string, unknown>, ctx: CrudCtx) =>
      query.ownRecords ? { created_by: { $eq: ctx.auth?.sub } } : { id: { $eq: null } },
    )
    const fullRoute = makeSortedRoute({ schema: querySchema.passthrough(), buildFilters })
    const params = new URLSearchParams({
      format: 'json',
      exportScope: 'full',
      'filter[conditions][0][field]': 'internal_note',
      'filter[conditions][0][op]': 'is',
      'filter[conditions][0][value]': 'sample',
    })
    const denied = await fullRoute.GET(new Request(`http://x/api/example/todos?${params}`))
    expect(denied.status).toBe(400)
    expect(buildFilters).not.toHaveBeenCalled()

    params.set('filter[conditions][0][field]', 'title')
    const allowed = await fullRoute.GET(new Request(`http://x/api/example/todos?${params}`))
    expect(allowed.status).toBe(200)
    expect(queryEngine.query.mock.calls.at(-1)?.[1]?.filters).toEqual({ created_by: { $eq: 'u1' } })
  })

  describe('afterList hook ordering on the export paths', () => {
    // Issue #5969: both export branches used to call serializeExport() before awaiting
    // hooks.afterList, so a hook that patches values the base query cannot compute reached
    // the JSON list response but never the exported file.
    const patchTitles = (res: any) => {
      for (const item of res.items) item.title = `patched:${item.title}`
    }

    it.each(['query engine', 'ORM fallback'])('signals only exports to afterList on the %s path', async (path) => {
      const afterList = jest.fn()
      const cacheEnabled = jest.spyOn(crudCacheHelpers, 'isCrudCacheEnabled').mockReturnValue(true)
      let emptyScope = false
      const hookedRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        list: {
          schema: querySchema,
          ...(path === 'query engine' ? { entityId: 'example.todo', fields: ['id', 'title'] } : {}),
        },
        hooks: {
          beforeList: (_query, ctx) => {
            if (emptyScope) ctx.organizationIds = []
          },
          afterList,
        },
      })
      const url = 'http://x/api/example/todos'
      try {
        for (const format of ['csv', 'json']) {
          const request = new Request(`${url}?format=${format}`)
          expect((await hookedRoute.GET(request)).status).toBe(200)
          expect(afterList).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ request, exportFormat: format }))
        }
        afterList.mockClear()
        for (const cacheStatus of ['miss', 'hit']) {
          const response = await hookedRoute.GET(new Request(url))
          expect(response.headers.get('x-om-cache')).toBe(cacheStatus)
        }
        emptyScope = true
        const empty = await hookedRoute.GET(new Request(`${url}?page=2`))
        expect((await empty.json()).items).toEqual([])
        expect(afterList).toHaveBeenCalledTimes(3)
        for (const [, context] of afterList.mock.calls) expect(context).not.toHaveProperty('exportFormat')
      } finally {
        cacheEnabled.mockRestore()
      }
    })

    it('GET applies afterList mutations to the query-engine export, matching the JSON list', async () => {
      const hookedRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema,
          entityId: 'example.todo',
          fields: ['id', 'title', 'is_done'],
          sortFieldMap: { id: 'id' },
          buildFilters: () => ({} as any),
          transformItem: (i: any) => ({ id: i.id, title: i.title }),
          allowCsv: true,
          csv: { headers: ['id', 'title'], row: (t: any) => [t.id, t.title], filename: 'todos.csv' },
        },
        hooks: { afterList: patchTitles },
      })

      const jsonRes = await hookedRoute.GET(new Request('http://x/api/example/todos'))
      expect((await jsonRes.json()).items[0].title).toBe('patched:A')

      const csvRes = await hookedRoute.GET(new Request('http://x/api/example/todos?format=csv'))
      expect((await csvRes.text()).split('\n')[1]).toBe('id-1,patched:A')
    })

    it('GET honors an afterList hook that replaces the export payload items', async () => {
      const replacingRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema,
          entityId: 'example.todo',
          fields: ['id', 'title', 'is_done'],
          sortFieldMap: { id: 'id' },
          buildFilters: () => ({} as any),
          transformItem: (i: any) => ({ id: i.id, title: i.title }),
          allowCsv: true,
          csv: { headers: ['id', 'title'], row: (t: any) => [t.id, t.title], filename: 'todos.csv' },
        },
        hooks: { afterList: (res: any) => { res.items = [{ id: 'replaced', title: 'Z' }] } },
      })

      const csvRes = await replacingRoute.GET(new Request('http://x/api/example/todos?format=csv'))
      expect((await csvRes.text()).split('\n').slice(1)).toEqual(['replaced,Z'])
    })

    it('GET applies afterList mutations to the ORM-fallback export', async () => {
      db['id-1'] = { id: 'id-1', title: 'A', organizationId: defaultOrganizationId, tenantId: defaultTenantId }
      const fallbackRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        list: {
          schema: querySchema,
          buildFilters: () => ({} as any),
          allowCsv: true,
          csv: { headers: ['id', 'title'], row: (t: any) => [t.id, t.title], filename: 'todos.csv' },
        },
        hooks: { afterList: patchTitles },
      })

      const jsonRes = await fallbackRoute.GET(new Request('http://x/api/example/todos'))
      expect((await jsonRes.json()).items[0].title).toBe('patched:A')

      db['id-1'] = { id: 'id-1', title: 'A', organizationId: defaultOrganizationId, tenantId: defaultTenantId }
      const csvRes = await fallbackRoute.GET(new Request('http://x/api/example/todos?format=csv'))
      expect((await csvRes.text()).split('\n')[1]).toBe('id-1,patched:A')
    })

    // #6019 review: on exportScope=full, items are normalized via normalizeFullRecordForExport
    // before the hook runs but the hook's own additions used to skip that normalization,
    // leaking `_`-prefixed metadata and un-flattened `cf_*` keys into the exported file.
    const addAssociationsMetadata = (res: any) => {
      for (const item of res.items) {
        item.title = `patched:${item.title}`
        item._associations = { ok: false, reason: 'lookup failed' }
        item.cf_color = 're-added'
      }
    }

    it('GET re-normalizes afterList output on the full-export query-engine path (#6019)', async () => {
      const fullExportRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema,
          entityId: 'example.todo',
          fields: ['id', 'title', 'is_done'],
          sortFieldMap: { id: 'id' },
          buildFilters: () => ({} as any),
          transformItem: (i: any) => ({ id: i.id, title: i.title }),
        },
        hooks: { afterList: addAssociationsMetadata },
      })

      const res = await fullExportRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
      const parsed = JSON.parse(await res.text())
      expect(parsed[0].Title).toBe('patched:A')
      expect(parsed[0].Color).toBe('re-added')
      expect(Object.keys(parsed[0])).not.toContain('_associations')
      expect(JSON.stringify(parsed)).not.toContain('lookup failed')
    })

    it('GET re-normalizes afterList output on the full-export ORM-fallback path (#6019)', async () => {
      db['id-1'] = { id: 'id-1', title: 'A', organizationId: defaultOrganizationId, tenantId: defaultTenantId }
      const fullFallbackRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        list: {
          schema: querySchema,
          buildFilters: () => ({} as any),
        },
        hooks: { afterList: addAssociationsMetadata },
      })

      const res = await fullFallbackRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
      const parsed = JSON.parse(await res.text())
      expect(parsed[0].Title).toBe('patched:A')
      expect(parsed[0].Color).toBe('re-added')
      expect(Object.keys(parsed[0])).not.toContain('_associations')
      expect(JSON.stringify(parsed)).not.toContain('lookup failed')
    })
  })

  describe('export loop termination', () => {
    const EXPORT_PAGE_SIZE = 1000

    afterEach(() => {
      queryEngine.query.mockImplementation(async (_entityId: any, _q: any) => ({ items: [{ id: 'id-1', title: 'A', is_done: false, organization_id: defaultOrganizationId, tenant_id: defaultTenantId }], total: 1 }))
    })

    const makeItems = (count: number, offset = 0) =>
      Array.from({ length: count }, (_, index) => ({
        id: `id-${offset + index}`,
        title: `Todo ${offset + index}`,
        is_done: false,
        organization_id: defaultOrganizationId,
        tenant_id: defaultTenantId,
      }))

    const queuePages = (pages: Array<Array<Record<string, unknown>>>, total: number) => {
      queryEngine.query.mockImplementation(async (_entityId: any, q: any) => {
        const page = q?.page?.page ?? 1
        return { items: pages[page - 1] ?? [], total }
      })
    }

    it('GET export enumerates every page even when total under-reports the result set', async () => {
      queuePages(
        [makeItems(EXPORT_PAGE_SIZE), makeItems(EXPORT_PAGE_SIZE, EXPORT_PAGE_SIZE), makeItems(5, EXPORT_PAGE_SIZE * 2)],
        3,
      )
      const res = await route.GET(new Request('http://x/api/example/todos?format=json'))
      expect(res.status).toBe(200)
      const parsed = JSON.parse(await res.text())
      expect(parsed).toHaveLength(EXPORT_PAGE_SIZE * 2 + 5)
      expect(queryEngine.query).toHaveBeenCalledTimes(3)
    })

    it('GET export terminates on a short final page instead of trusting an inflated total', async () => {
      queuePages([makeItems(4)], 10_000)
      const res = await route.GET(new Request('http://x/api/example/todos?format=json'))
      expect(res.status).toBe(200)
      const parsed = JSON.parse(await res.text())
      expect(parsed).toHaveLength(4)
      expect(queryEngine.query).toHaveBeenCalledTimes(1)
    })

    it.each(['view', 'full'])('preserves %s CSV bytes, transformations, and first-page metadata with row-only continuations', async (scope) => {
      const meta = {
        listCountCapWarning: { entity: 'example.todo', cap: 3 },
        partialIndexWarning: { entity: 'example.todo', entityLabel: 'Todo', baseCount: 1200, indexedCount: 1000, scope: 'scoped' },
      }
      const pages = [makeItems(EXPORT_PAGE_SIZE), makeItems(1, EXPORT_PAGE_SIZE)]
      const itemsForPage = (page: number) => pages[page - 1].map((item) => ({ ...item }))
      const transformItem = jest.fn((item: ReturnType<typeof makeItems>[number]) => {
        item.title = `raw:${item.title}`
        return { id: item.id, title: `view:${item.title}` }
      })
      const afterList = jest.fn()
      const hookedRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'example.todo' },
        list: {
          schema: querySchema,
          entityId: 'example.todo',
          fields: ['id', 'title'],
          sortFieldMap: { id: 'id' },
          buildFilters: () => ({ id: { $nin: ['hidden'] } }),
          transformItem,
          allowCsv: true,
          csv: { headers: ['id', 'title'], row: (row) => [row.id, row.title], filename: 'todos.csv' },
        },
        hooks: { afterList },
      })
      const request = () => new Request(`http://x/api/example/todos?format=csv&sortField=id&exportScope=${scope}`)
      const counted = {
        query: jest.fn().mockImplementation(async (_entity: string, options: QueryOptions) => ({
          items: itemsForPage(options.page?.page ?? 1),
          page: options.page?.page ?? 1,
          pageSize: EXPORT_PAGE_SIZE,
          total: 3,
          meta,
        })),
      }
      const originalResolve = resolveContainerValue.getMockImplementation()!
      resolveContainerValue.mockImplementation((name) => name === 'queryEngine' ? counted : originalResolve(name))
      try {
        const baseline = await hookedRoute.GET(request())
        expect(baseline.status).toBe(200)
        const expected = await baseline.text()
        expect(counted.query).toHaveBeenCalledTimes(2)
        counted.query.mockClear()
        transformItem.mockClear()
        afterList.mockClear()

        const read = jest.fn().mockImplementation(async (_entity: string, options: QueryOptions) => ({ items: itemsForPage(options.page?.page ?? 1) }))
        registerExportContinuation(counted, counted.query, read)
        const result = await hookedRoute.GET(request())
        expect(result.status).toBe(200)
        expect([...result.headers]).toEqual([...baseline.headers])
        expect(JSON.parse(result.headers.get('x-om-partial-index')!)).toEqual({
          type: 'partial_index', ...meta.partialIndexWarning,
        })
        expect(await result.text()).toBe(expected)
        expect(expected).toContain(scope === 'full' ? 'raw:Todo 1000' : 'view:raw:Todo 1000')
        expect(counted.query).toHaveBeenCalledTimes(1)
        expect(read).toHaveBeenCalledTimes(1)
        expect(read).toHaveBeenCalledWith('example.todo', expect.objectContaining({
          tenantId: defaultTenantId,
          organizationIds: [defaultOrganizationId],
          filters: { id: { $nin: ['hidden'] } },
          page: { page: 2, pageSize: EXPORT_PAGE_SIZE },
          sort: [{ field: 'id', dir: 'asc' }],
        }))
        expect(transformItem).toHaveBeenCalledTimes(EXPORT_PAGE_SIZE + 1)
        expect(afterList).toHaveBeenCalledTimes(1)
        expect(afterList).toHaveBeenCalledWith(expect.objectContaining({
          total: 3, page: 1, pageSize: EXPORT_PAGE_SIZE + 1, meta,
        }), expect.anything())
      } finally {
        resolveContainerValue.mockImplementation(originalResolve)
      }
    })

    it('GET export fails closed at the page ceiling rather than serializing a partial export', async () => {
      const fullPage = makeItems(EXPORT_PAGE_SIZE)
      queryEngine.query.mockImplementation(async () => ({ items: fullPage, total: EXPORT_PAGE_SIZE }))
      const res = await route.GET(new Request('http://x/api/example/todos?format=json'))
      expect(res.status).toBe(500)
      expect(queryEngine.query).toHaveBeenCalledTimes(1000)
    })
  })

  describe('list.transformItem request context', () => {
    const EXPORT_PAGE_SIZE = 1000
    type TransformItem = NonNullable<ListConfig<z.infer<typeof querySchema>>['transformItem']>

    afterEach(() => {
      queryEngine.query.mockImplementation(async (_entityId: any, _q: any) => ({ items: [{ id: 'id-1', title: 'A', is_done: false, organization_id: defaultOrganizationId, tenant_id: defaultTenantId }], total: 1 }))
    })

    const makeItems = (count: number, offset = 0) =>
      Array.from({ length: count }, (_, index) => ({
        id: `id-${offset + index}`,
        title: `Todo ${offset + index}`,
        is_done: false,
        organization_id: defaultOrganizationId,
        tenant_id: defaultTenantId,
      }))

    const makeContextRoute = (transformItem: TransformItem) => makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
      indexer: { entityType: 'example.todo' },
      list: {
        schema: querySchema,
        entityId: 'example.todo',
        fields: ['id', 'title'],
        sortFieldMap: { id: 'id' },
        buildFilters: () => ({} as any),
        transformItem,
      },
    })

    const expectedContext = (format?: string) => expect.objectContaining({
      auth: expect.objectContaining({ sub: 'u1', tenantId: defaultTenantId }),
      container: expect.anything(),
      query: expect.objectContaining({ page: 1, pageSize: 50, sortField: 'id', ...(format ? { format } : {}) }),
    })

    it('passes the request context and validated query to transformItem on the list path', async () => {
      const transformItem = jest.fn((item: { id: string; title: string }, ctx: Parameters<TransformItem>[1]) => ({
        id: item.id,
        title: item.title,
        viewer: ctx?.auth?.sub,
      }))
      const res = await makeContextRoute(transformItem).GET(new Request('http://x/api/example/todos'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.items).toEqual([expect.objectContaining({ id: 'id-1', title: 'A', viewer: 'u1' })])
      expect(transformItem).toHaveBeenCalledTimes(1)
      expect(transformItem).toHaveBeenCalledWith(expect.objectContaining({ id: 'id-1' }), expectedContext())
    })

    it('passes the same context to transformItem for every export continuation page', async () => {
      const pages = [makeItems(EXPORT_PAGE_SIZE), makeItems(2, EXPORT_PAGE_SIZE)]
      queryEngine.query.mockImplementation(async (_entityId: any, q: any) => {
        const page = q?.page?.page ?? 1
        return { items: (pages[page - 1] ?? []).map((item) => ({ ...item })), total: EXPORT_PAGE_SIZE + 2 }
      })
      const transformItem = jest.fn((item: { id: string; title: string }, _ctx: Parameters<TransformItem>[1]) => ({
        id: item.id,
        title: item.title,
      }))
      const res = await makeContextRoute(transformItem).GET(new Request('http://x/api/example/todos?format=json'))
      expect(res.status).toBe(200)
      expect(JSON.parse(await res.text())).toHaveLength(EXPORT_PAGE_SIZE + 2)
      expect(transformItem).toHaveBeenCalledTimes(EXPORT_PAGE_SIZE + 2)
      const continuationCall = transformItem.mock.calls.find(([item]) => item.id === `id-${EXPORT_PAGE_SIZE}`)
      expect(continuationCall?.[1]).toEqual(expectedContext('json'))
      expect(continuationCall?.[1]).toBe(transformItem.mock.calls[0][1])
    })

    it('keeps one-argument transformItem callbacks working', async () => {
      const transformItem: TransformItem = (item: { id: string; title: string }) => ({ id: item.id, title: `seen:${item.title}` })
      const directCall = { id: 'direct', title: 'Direct' }
      expect(transformItem(directCall)).toEqual({ id: 'direct', title: 'seen:Direct' })
      const res = await makeContextRoute(transformItem).GET(new Request('http://x/api/example/todos'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.items).toEqual([expect.objectContaining({ id: 'id-1', title: 'seen:A' })])
    })
  })

  it('POST creates entity, saves custom fields, emits created event', async () => {
    const res = await route.POST(new Request('http://x/api/example/todos', { method: 'POST', body: JSON.stringify({ title: 'B', is_done: true, cf_priority: 3 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(201)
    const data = await res.json()
    expect(data.id).toBeDefined()
    // CF saved
    expect(mockDataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({ notify: false }))
    expect(setRecordCustomFields).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ entityId: 'example.todo', values: { priority: 3 } }))
    // Event + indexer delegated to data engine
    expect(mockDataEngine.emitOrmEntityEvent).toHaveBeenCalledTimes(1)
    const createdCall = mockDataEngine.emitOrmEntityEvent.mock.calls.at(0)
    expect(createdCall).toBeDefined()
    const [createdArgs] = createdCall!
    expect(createdArgs.action).toBe('created')
    expect(createdArgs.identifiers.id).toBe(data.id)
    expect(createdArgs.events?.module).toBe('example')
    expect(createdArgs.events?.entity).toBe('todo')
    expect(createdArgs.indexer?.entityType).toBe('example.todo')
    // Entity in db
    const rec = db[data.id]
    expect(rec).toBeTruthy()
    expect(rec.title).toBe('B')
    expect(rec.isDone).toBe(true)
  })

  it('PUT updates entity, saves custom fields, emits updated event', async () => {
    // Seed
    const created = em.create(Todo, { title: 'X', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    // Force UUID id to satisfy validation
    created.id = '123e4567-e89b-12d3-a456-426614174001'
    await em.persist(created).flush()
    const res = await route.PUT(new Request('http://x/api/example/todos', { method: 'PUT', body: JSON.stringify({ id: created.id, title: 'X2', cf_priority: 5 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(200)
    expect(mockDataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({ notify: false }))
    expect(setRecordCustomFields).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ values: { priority: 5 } }))
    expect(mockDataEngine.emitOrmEntityEvent).toHaveBeenCalledTimes(1)
    const updatedCall = mockDataEngine.emitOrmEntityEvent.mock.calls.at(0)
    expect(updatedCall).toBeDefined()
    const [updatedArgs] = updatedCall!
    expect(updatedArgs.action).toBe('updated')
    expect(updatedArgs.identifiers.id).toBe(created.id)
    expect(updatedArgs.indexer?.entityType).toBe('example.todo')
    expect(db[created.id].title).toBe('X2')
  })

  it('POST rolls back the created entity when the custom field write fails', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => { throw new Error('cf write failed') })
    const res = await route.POST(new Request('http://x/api/example/todos', { method: 'POST', body: JSON.stringify({ title: 'Atomic', is_done: true, cf_priority: 3 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(500)
    // Entity write was rolled back together with the failed custom field write
    expect(Object.values(db)).toHaveLength(0)
    // No created event/index is emitted for a rolled-back create
    expect(mockDataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })

  it('returns a retryable 503 when a handler hits a transient DB connection failure', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    })
    const res = await route.POST(new Request('http://x/api/example/todos', { method: 'POST', body: JSON.stringify({ title: 'Exhausted', is_done: true, cf_priority: 3 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('2')
    const body = await res.json()
    expect(body.code).toBe('DATABASE_UNAVAILABLE')
    expect(typeof body.requestId).toBe('string')
    expect(res.headers.get('x-request-id')).toBe(body.requestId)
    // The failed write is still rolled back — no created event/index leaks out.
    expect(Object.values(db)).toHaveLength(0)
    expect(mockDataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })

  it('returns a retryable 503 when the pg pool times out acquiring a connection', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw new Error('timeout exceeded when trying to connect')
    })
    const res = await route.POST(new Request('http://x/api/example/todos', { method: 'POST', body: JSON.stringify({ title: 'Pool timeout', is_done: true, cf_priority: 3 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('2')
    const body = await res.json()
    expect(body.code).toBe('DATABASE_UNAVAILABLE')
  })

  it('echoes an inbound x-request-id on the 503 transient-DB response', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    })
    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Exhausted', is_done: true, cf_priority: 3 }),
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-fixed-503' },
    }))
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.requestId).toBe('req-fixed-503')
    expect(res.headers.get('x-request-id')).toBe('req-fixed-503')
  })

  it('returns DATABASE_ERROR for an unmapped Postgres SQLSTATE without leaking driver detail', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw Object.assign(new Error('relation "missing_table" does not exist'), { code: '42P01' })
    })
    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Undefined table', is_done: true, cf_priority: 3 }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.code).toBe('DATABASE_ERROR')
    expect(typeof body.requestId).toBe('string')
    expect(JSON.stringify(body)).not.toContain('42P01')
    expect(JSON.stringify(body)).not.toContain('missing_table')
  })

  it('returns PERSISTENCE_ERROR for a MikroORM ValidationError with no Postgres SQLSTATE', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw new MikroOrmValidationError('entity failed validation')
    })
    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Invalid entity', is_done: true, cf_priority: 3 }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.code).toBe('PERSISTENCE_ERROR')
    expect(typeof body.requestId).toBe('string')
  })

  it('returns PERSISTENCE_ERROR for a MikroORM NotFoundError with no Postgres SQLSTATE', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw new MikroOrmNotFoundError('entity not found')
    })
    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Missing entity', is_done: true, cf_priority: 3 }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.code).toBe('PERSISTENCE_ERROR')
  })

  it('does not misclassify a Node system error code as a database error', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:80'), { code: 'ECONNREFUSED' })
    })
    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Unrelated socket failure', is_done: true, cf_priority: 3 }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.code).toBe('INTERNAL_ERROR')
  })

  it('returns a correlated 409 without leaking the constraint name when a handler hits a foreign key violation', async () => {
    setRecordCustomFields.mockImplementationOnce(async () => {
      // Mirror MikroORM's wrapping: the pg error sits behind `previous`, and the
      // wrapper only carries the message.
      throw Object.assign(
        new Error('update or delete on table "users" violates foreign key constraint "sidebar_variants_user_id_foreign" on table "sidebar_variants"'),
        { previous: { code: '23503', constraint: 'sidebar_variants_user_id_foreign' } },
      )
    })
    const res = await route.POST(new Request('http://x/api/example/todos', { method: 'POST', body: JSON.stringify({ title: 'Referenced', is_done: true, cf_priority: 3 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('FOREIGN_KEY_VIOLATION')
    // Internal schema names stay in the server log, never in the client body.
    expect(body.constraint).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('sidebar_variants_user_id_foreign')
    // Same correlation contract as the generic 500 path.
    expect(typeof body.requestId).toBe('string')
    expect(res.headers.get('x-request-id')).toBe(body.requestId)
    expect(Object.values(db)).toHaveLength(0)
    expect(mockDataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })

  it('returns a correlated 409 without leaking the constraint name when a handler hits a unique violation (#6467)', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    } satisfies TelemetryRuntime)
    try {
      setRecordCustomFields.mockImplementationOnce(async () => {
        // Same MikroORM wrapping shape as the FK case — pg fields on `previous`.
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "customer_interactions_email_dedupe_uq"'),
          { previous: { code: '23505', constraint: 'customer_interactions_email_dedupe_uq' } },
        )
      })
      const res = await route.POST(new Request('http://x/api/example/todos', { method: 'POST', body: JSON.stringify({ title: 'Dup email', is_done: true, cf_priority: 3 }), headers: { 'content-type': 'application/json', 'x-request-id': 'req-unique-409' } }))
      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.code).toBe('UNIQUE_VIOLATION')
      expect(body.error).toBe('A record with the same unique values already exists')
      expect(body.constraint).toBeUndefined()
      expect(JSON.stringify(body)).not.toContain('customer_interactions_email_dedupe_uq')
      expect(body.requestId).toBe('req-unique-409')
      expect(res.headers.get('x-request-id')).toBe(body.requestId)
      expect(Object.values(db)).toHaveLength(0)
      expect(mockDataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        {
          module: 'crud',
          code: 'crud.unique_violation',
          attributes: { requestId: 'req-unique-409', errorName: 'UniqueViolation', constraint: 'customer_interactions_email_dedupe_uq' },
        },
      )
    } finally {
      resetTelemetryRuntime()
    }
  })

  it('emits om.crud.conflict once per 409 across stale PUT optimistic lock, FK violation, unique violation, and command conflict', async () => {
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      recordMetric: (point) => {
        points.push(point)
      },
      reportError: () => {},
      shutdown: async () => {},
    })

    try {
      // 1. Stale updatedAt on a CRUD PUT -> exactly one optimistic_lock / crud counter
      const created = em.create(Todo, {
        title: 'Initial',
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        tenantId: '123e4567-e89b-12d3-a456-426614174000',
      }) as Rec
      created.id = '123e4567-e89b-12d3-a456-426614174099'
      await em.persist(created).flush()

      const ossGuard = createOptimisticLockGuardService({
        getEm: () => em as never,
        envValue: 'all',
        readers: { 'example.todo': async () => '2026-12-10T10:05:00.000Z' },
      })
      crudMutationGuardService = {
        validateMutation: jest.fn((input) => ossGuard.validateMutation(input)),
        afterMutationSuccess: jest.fn((input) => ossGuard.afterMutationSuccess(input)),
      }

      const stalePutRes = await route.PUT(new Request('http://x/api/example/todos', {
        method: 'PUT',
        body: JSON.stringify({ id: created.id, title: 'Stale edit' }),
        headers: {
          'content-type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T10:00:00.000Z',
        },
      }))
      expect(stalePutRes.status).toBe(409)
      const stalePutBody = await stalePutRes.json()
      expect(stalePutBody.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

      // 2. FK violation (23503) -> exactly one foreign_key_violation / crud counter
      crudMutationGuardService = null
      setRecordCustomFields.mockImplementationOnce(async () => {
        throw Object.assign(new Error('fk violation'), { previous: { code: '23503', constraint: 'todo_fk' } })
      })
      const fkRes = await route.POST(new Request('http://x/api/example/todos', {
        method: 'POST',
        body: JSON.stringify({ title: 'FK error', is_done: false, cf_priority: 1 }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(fkRes.status).toBe(409)

      // 3. Unique violation (23505) -> exactly one unique_violation / crud counter
      setRecordCustomFields.mockImplementationOnce(async () => {
        throw Object.assign(new Error('unique violation'), { previous: { code: '23505', constraint: 'todo_uq' } })
      })
      const uqRes = await route.POST(new Request('http://x/api/example/todos', {
        method: 'POST',
        body: JSON.stringify({ title: 'Unique error', is_done: false, cf_priority: 1 }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(uqRes.status).toBe(409)

      // 4. Command-level assertOptimisticLock thrown through makeCrudRoute -> handleError does NOT double-count
      commandBus.execute.mockImplementationOnce(async () => {
        assertOptimisticLock({
          resourceKind: 'example.todo',
          resourceId: created.id,
          expected: '2026-12-10T10:00:00.000Z',
          current: '2026-12-10T10:05:00.000Z',
          envValue: 'all',
        })
        return { result: {}, logEntry: { id: 'log-1' } }
      })
      const cmdRoute = makeCrudRoute({
        metadata: { PUT: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        events: { module: 'example', entity: 'todo', persistent: false },
        actions: {
          update: {
            commandId: 'example.todo.update',
            schema: z.object({ id: z.string(), title: z.string() }),
            mapInput: ({ parsed }) => ({ body: parsed }),
            response: ({ result }) => result,
          },
        },
      })
      const cmdRes = await cmdRoute.PUT(new Request('http://x/api/example/todos', {
        method: 'PUT',
        body: JSON.stringify({ id: created.id, title: 'Cmd stale' }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(cmdRes.status).toBe(409)

      expect(points).toEqual([
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: { kind: 'optimistic_lock', path: 'crud', 'resource.kind': 'example.todo' },
        },
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: { kind: 'foreign_key_violation', path: 'crud', 'resource.kind': 'example.todo' },
        },
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: { kind: 'unique_violation', path: 'crud', 'resource.kind': 'example.todo' },
        },
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: { kind: 'optimistic_lock', path: 'command', 'resource.kind': 'example.todo' },
        },
      ])
    } finally {
      resetTelemetryRuntime()
    }
  })

  it('POST surfaces CRUD side-effect failures after custom field writes', async () => {
    mockDataEngine.emitOrmEntityEvent.mockImplementationOnce(async () => {
      throw new Error('index write failed')
    })

    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Indexed', is_done: true, cf_priority: 3 }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(500)
    expect(mockDataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({ notify: false }))
    expect(mockDataEngine.emitOrmEntityEvent).toHaveBeenCalledTimes(1)
  })

  it('PUT rolls back the entity update when the custom field write fails', async () => {
    const created = em.create(Todo, { title: 'Before', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    created.id = '123e4567-e89b-12d3-a456-426614174003'
    await em.persist(created).flush()
    setRecordCustomFields.mockImplementationOnce(async () => { throw new Error('cf write failed') })
    const res = await route.PUT(new Request('http://x/api/example/todos', { method: 'PUT', body: JSON.stringify({ id: created.id, title: 'After', cf_priority: 5 }), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(500)
    // The scalar update was rolled back together with the failed custom field write
    expect(db[created.id].title).toBe('Before')
    expect(mockDataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })

  it('DELETE soft-deletes entity and emits deleted event', async () => {
    const created = em.create(Todo, { title: 'Y', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    created.id = '123e4567-e89b-12d3-a456-426614174002'
    await em.persist(created).flush()
    const res = await route.DELETE(new Request(`http://x/api/example/todos?id=${created.id}`, { method: 'DELETE' }))
    expect(res.status).toBe(200)
    expect(mockDataEngine.emitOrmEntityEvent).toHaveBeenCalledTimes(1)
    const deletedCall = mockDataEngine.emitOrmEntityEvent.mock.calls.at(0)
    expect(deletedCall).toBeDefined()
    const [deletedArgs] = deletedCall!
    expect(deletedArgs.action).toBe('deleted')
    expect(deletedArgs.identifiers.id).toBe(created.id)
    expect(deletedArgs.indexer?.entityType).toBe('example.todo')
    expect(db[created.id].deletedAt).toBeInstanceOf(Date)
  })

  it('PUT and DELETE accept v6-v8, nil, and lowercase max UUIDs and reject invalid versions or shapes', async () => {
    const validIds = [
      '1ec9414c-232a-6b00-b3c8-9e6bdeced846', // v6
      '017f22e2-79b0-7cc3-98c4-dc0c0c07398f', // v7
      '320c3d4d-cc00-875b-8ec9-32363a3c8c4f', // v8
      '00000000-0000-0000-0000-000000000000', // nil
      'ffffffff-ffff-ffff-ffff-ffffffffffff', // lowercase max
    ]
    for (const id of validIds) {
      const created = em.create(Todo, { title: 'Before', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
      created.id = id
      await em.persist(created).flush()
      const putRes = await route.PUT(new Request('http://x/api/example/todos', {
        method: 'PUT',
        body: JSON.stringify({ id, title: 'After' }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(putRes.status).toBe(200)
      const deleteRes = await route.DELETE(new Request(`http://x/api/example/todos?id=${id}`, { method: 'DELETE' }))
      expect(deleteRes.status).toBe(200)
    }

    const invalidIds = [
      '123e4567-e89b-02d3-a456-426614174000', // version 0
      '123e4567-e89b-92d3-a456-426614174000', // version 9
      'a1b2c3d4-e5f6-0789-0123-456789abcdef', // raw SHA-256 shape
      'not-a-uuid',
    ]
    for (const id of invalidIds) {
      const putRes = await route.PUT(new Request('http://x/api/example/todos', {
        method: 'PUT',
        body: JSON.stringify({ id, title: 'After' }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(putRes.status).toBe(400)
      const deleteRes = await route.DELETE(new Request(`http://x/api/example/todos?id=${id}`, { method: 'DELETE' }))
      expect(deleteRes.status).toBe(400)
    }
  })

  it('denies mutations instead of falling back from empty filter ids', async () => {
    const created = em.create(Todo, { title: 'Scoped', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    created.id = '123e4567-e89b-12d3-a456-426614174052'
    await em.persist(created).flush()
    mockOrganizationScopeOverride = {
      selectedId: ` ${defaultOrganizationId} `,
      filterIds: [],
      allowedIds: null,
      tenantId: defaultTenantId,
    }

    const updateResponse = await route.PUT(new Request('http://x/api/example/todos', {
      method: 'PUT',
      body: JSON.stringify({ id: created.id, title: 'Scoped Updated' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(updateResponse.status).toBe(403)
    await expect(updateResponse.json()).resolves.toMatchObject({ code: 'organization_scope_empty' })
    expect(mockDataEngine.updateOrmEntity).not.toHaveBeenCalled()

    const deleteResponse = await route.DELETE(new Request(`http://x/api/example/todos?id=${created.id}`, { method: 'DELETE' }))

    expect(deleteResponse.status).toBe(403)
    await expect(deleteResponse.json()).resolves.toMatchObject({ code: 'organization_scope_empty' })
    expect(mockDataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it('does not call data services when the resolved organization scope is explicitly empty', async () => {
    mockOrganizationScopeOverride = {
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: defaultTenantId,
    }

    const listResponse = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10'))
    expect(listResponse.status).toBe(200)
    await expect(listResponse.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    })
    expect(queryEngine.query).not.toHaveBeenCalled()

    mockTranslate.mockImplementationOnce(() => 'Zabroniony')
    const createResponse = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Blocked' }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(createResponse.status).toBe(403)
    expect(mockTranslate).toHaveBeenCalledWith('api.errors.forbidden', 'Forbidden')
    await expect(createResponse.json()).resolves.toEqual({ error: 'Zabroniony', code: 'organization_scope_empty' })
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  it('PUT mutation guard uses server-resolved resource identity and organization scope', async () => {
    crudMutationGuardService = {
      validateMutation: jest.fn().mockResolvedValue({
        ok: true,
        shouldRunAfterSuccess: true,
      }),
      afterMutationSuccess: jest.fn().mockResolvedValue(undefined),
    }

    mockOrganizationScopeOverride = {
      selectedId: defaultOrganizationId,
      filterIds: [defaultOrganizationId],
      allowedIds: [defaultOrganizationId],
      tenantId: defaultTenantId,
    }

    const created = em.create(Todo, {
      title: 'X',
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: '123e4567-e89b-12d3-a456-426614174000',
    }) as Rec
    created.id = '123e4567-e89b-12d3-a456-426614174051'
    await em.persist(created).flush()

    const res = await route.PUT(new Request('http://x/api/example/todos', {
      method: 'PUT',
      body: JSON.stringify({ id: created.id, title: 'X2' }),
      headers: {
        'content-type': 'application/json',
        'x-om-spoof-kind': 'spoof.kind',
        'x-om-spoof-id': 'spoof-id',
      },
    }))

    expect(res.status).toBe(200)
    expect(crudMutationGuardService.validateMutation).toHaveBeenCalledTimes(1)
    expect(crudMutationGuardService.validateMutation).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'example.todo',
      resourceId: created.id,
      organizationScope: mockOrganizationScopeOverride,
      requestHeaders: expect.any(Headers),
    }))
    expect(crudMutationGuardService.afterMutationSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: created.id,
      organizationScope: mockOrganizationScopeOverride,
    }))
  })

  it('DELETE command route delegates event emission to CommandBus (no factory-level emission)', async () => {
    const indexedId = 'line-999'
    commandBus.execute.mockResolvedValue({
      result: { lineId: indexedId, orderId: 'order-1' },
      logEntry: { id: 'log-1' },
    })
    const commandRoute = makeCrudRoute({
      metadata: { DELETE: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        delete: {
          commandId: 'example.todo.delete',
          schema: z.any(),
          response: () => ({ ok: true }),
        },
      },
    })
    const res = await commandRoute.DELETE(new Request('http://x/api/example/todos/command', { method: 'DELETE', body: JSON.stringify({}), headers: { 'content-type': 'application/json' } }))
    expect(res.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledWith('example.todo.delete', expect.anything())
    // Command-based paths delegate side effects (events + indexing) entirely to the
    // CommandBus via flushCrudSideEffects(). The factory itself must NOT emit events
    // to avoid duplicates (see commit 3f999f35).
    expect(mockDataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })

  // #5741 — a route whose verbs are all command-backed used to declare `indexer:` that no
  // code ever read, so `entity_indexes` was never maintained for it and nothing said so.
  describe('command routes honour the route-declared indexer', () => {
    const routeIndexer = { entityType: 'example.todo' }

    const buildCommandRoute = () => makeCrudRoute({
      metadata: { POST: { requireAuth: true }, PUT: { requireAuth: true }, DELETE: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: routeIndexer,
      actions: {
        create: { commandId: 'example.todo.create', schema: z.any(), response: () => ({ ok: true }) },
        update: { commandId: 'example.todo.update', schema: z.any(), response: () => ({ ok: true }) },
        delete: { commandId: 'example.todo.delete', schema: z.any(), response: () => ({ ok: true }) },
      },
    })

    // Stands in for every core command handler that ends in `emitCrudSideEffects({ events })`
    // with no `indexer` of its own — customers/commands/tags.ts, catalog/commands/prices.ts.
    const markEventsOnly = (action: 'created' | 'updated' | 'deleted', entity: object) => async () => {
      mockDataEngine.markOrmEntityChange({
        action,
        entity,
        events: { module: 'example', entity: 'todo' },
        identifiers: { id: 'todo-1', organizationId: defaultOrganizationId, tenantId: defaultTenantId },
      } as any)
      await mockDataEngine.flushOrmEntityChanges()
      return { result: { id: 'todo-1' }, logEntry: { id: 'log-1' } }
    }

    const flushedEntries = () => mockDataEngine.emitOrmEntityEvent.mock.calls.map(([entry]) => entry as any)

    it.each([
      ['POST', 'created' as const],
      ['PUT', 'updated' as const],
      ['DELETE', 'deleted' as const],
    ])('%s applies the declaration to the handler\'s events-only mark', async (method, action) => {
      commandBus.execute.mockImplementation(markEventsOnly(action, new Todo()))
      const route = buildCommandRoute()
      const res = await (route as any)[method](new Request('http://x/api/example/todos/command?id=todo-1', {
        method,
        body: JSON.stringify({ id: 'todo-1' }),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBeLessThan(400)
      expect(flushedEntries()).toEqual([expect.objectContaining({ action, indexer: routeIndexer })])
      // The declaration is scoped to the command; it must not linger for later writes.
      expect(mockDataEngine.setDefaultIndexerConfig).toHaveBeenLastCalledWith(null)
    })

    it('leaves a handler-supplied indexer in place', async () => {
      const handlerIndexer = { entityType: 'example.todo_handler_owned' }
      commandBus.execute.mockImplementation(async () => {
        mockDataEngine.markOrmEntityChange({
          action: 'created',
          entity: new Todo(),
          events: { module: 'example', entity: 'todo' },
          indexer: handlerIndexer,
          identifiers: { id: 'todo-1', organizationId: defaultOrganizationId, tenantId: defaultTenantId },
        } as any)
        await mockDataEngine.flushOrmEntityChanges()
        return { result: { id: 'todo-1' }, logEntry: { id: 'log-1' } }
      })
      const route = buildCommandRoute()
      const res = await route.POST(new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBeLessThan(400)
      expect(flushedEntries()).toEqual([expect.objectContaining({ indexer: handlerIndexer })])
    })

    it('never declares an indexer the route did not configure', async () => {
      commandBus.execute.mockImplementation(markEventsOnly('created', new Todo()))
      const route = makeCrudRoute({
        metadata: { POST: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        actions: {
          create: { commandId: 'example.todo.create', schema: z.any(), response: () => ({ ok: true }) },
        },
      })
      const res = await route.POST(new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBeLessThan(400)
      expect(mockDataEngine.setDefaultIndexerConfig).not.toHaveBeenCalled()
      expect(flushedEntries()).toEqual([expect.not.objectContaining({ indexer: expect.anything() })])
    })

    it('clears the declaration when the command throws', async () => {
      commandBus.execute.mockRejectedValue(new Error('boom'))
      const route = buildCommandRoute()
      await route.POST(new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      }))

      expect(mockDataEngine.setDefaultIndexerConfig).toHaveBeenLastCalledWith(null)
    })

    describe('the undischarged-declaration warning', () => {
      // The warning is the only part of this change a module author ever sees, so it is pinned
      // in both directions: present when a handler drops the write, absent on the happy path.
      const logRecords: LoggerExtensionRecord[] = []
      const undischargedWarnings = () => logRecords.filter((record) =>
        record.level === 'warn' && String(record.message).includes('did not discharge'))

      beforeEach(() => {
        logRecords.length = 0
        registerLoggerExtension({ emit: (record) => logRecords.push(record) })
      })
      afterEach(() => { resetLoggerExtension() })

      it('warns once, naming the command, when the handler marks nothing at all', async () => {
        commandBus.execute.mockImplementation(async () => ({ result: { id: 'todo-1' }, logEntry: { id: 'log-1' } }))
        const route = buildCommandRoute()
        const res = await route.POST(new Request('http://x/api/example/todos/command', {
          method: 'POST',
          body: JSON.stringify({}),
          headers: { 'content-type': 'application/json' },
        }))

        expect(res.status).toBeLessThan(400)
        const warnings = undischargedWarnings()
        expect(warnings).toHaveLength(1)
        expect(warnings[0].fields).toMatchObject({
          operation: 'created',
          commandId: 'example.todo.create',
          entityType: routeIndexer.entityType,
        })
      })

      it('stays silent when the handler discharges the declaration', async () => {
        commandBus.execute.mockImplementation(markEventsOnly('created', new Todo()))
        const route = buildCommandRoute()
        const res = await route.POST(new Request('http://x/api/example/todos/command', {
          method: 'POST',
          body: JSON.stringify({}),
          headers: { 'content-type': 'application/json' },
        }))

        expect(res.status).toBeLessThan(400)
        expect(undischargedWarnings()).toHaveLength(0)
      })
    })
  })

  it('POST command route runs mutation guards before executing the command', async () => {
    const guardValidate = jest.fn(async (_input: any) => ({ ok: false, status: 403, message: 'Blocked by test guard' }))
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.block-command-create',
      targetEntity: 'example.todo',
      operations: ['create'],
      validate: guardValidate,
    }] }])
    const commandRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        create: {
          commandId: 'example.todo.create',
          schema: createSchema,
          response: () => ({ ok: true }),
        },
      },
    })

    const res = await commandRoute.POST(new Request('http://x/api/example/todos/command', {
      method: 'POST',
      body: JSON.stringify({ title: 'A' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(403)
    expect(guardValidate).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'example.todo',
      resourceId: null,
      operation: 'create',
      mutationPayload: expect.objectContaining({ title: 'A' }),
    }))
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('POST command route merges guard modifiedPayload and runs afterSuccess with the command result id', async () => {
    commandBus.execute.mockResolvedValue({ result: { id: 'cmd-created-1' }, logEntry: { id: 'log-1' } })
    const guardAfterSuccess = jest.fn(async () => {})
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.rewrite-command-create',
      targetEntity: 'example.todo',
      operations: ['create'],
      validate: async (_input: any) => ({ ok: true, modifiedPayload: { title: 'FROM-GUARD' }, shouldRunAfterSuccess: true }),
      afterSuccess: guardAfterSuccess,
    }] }])
    const commandRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        create: {
          commandId: 'example.todo.create',
          schema: createSchema,
          response: () => ({ ok: true }),
        },
      },
    })

    const res = await commandRoute.POST(new Request('http://x/api/example/todos/command', {
      method: 'POST',
      body: JSON.stringify({ title: 'A' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(201)
    expect(commandBus.execute).toHaveBeenCalledWith('example.todo.create', expect.objectContaining({
      input: expect.objectContaining({ title: 'FROM-GUARD' }),
    }))
    expect(guardAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'cmd-created-1',
      operation: 'create',
    }))
  })

  // Issue #5045 — a deliberate interceptor rejection must not be laundered into a generic 500.
  const interceptorErrorRoute = () => makeCrudRoute({
    metadata: { POST: { requireAuth: true } },
    orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
    indexer: { entityType: 'example.todo' },
    actions: {
      create: {
        commandId: 'example.todo.create',
        schema: createSchema,
        response: () => ({ ok: true }),
      },
    },
  })

  const postInterceptorErrorRequest = (route: ReturnType<typeof interceptorErrorRoute>) => route.POST(
    new Request('http://x/api/example/todos/command', {
      method: 'POST',
      body: JSON.stringify({ title: 'A' }),
      headers: { 'content-type': 'application/json' },
    }),
  )

  it('POST command route keeps the generic 500 when an interceptor blocks without a status', async () => {
    commandBus.execute.mockRejectedValue(new CommandInterceptorError('Missing required fields: VAT id'))

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({
      error: 'Internal server error',
      message: 'Something went wrong. Please try again later.',
      requestId: expect.any(String),
      code: 'INTERNAL_ERROR',
    })
  })

  it('POST command route surfaces the interceptor status and message when the block carries a status', async () => {
    commandBus.execute.mockRejectedValue(
      new CommandInterceptorError('Missing required fields: VAT id', { status: 422 }),
    )

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ error: 'Missing required fields: VAT id' })
  })

  it('POST command route surfaces the interceptor body verbatim when one is supplied', async () => {
    commandBus.execute.mockRejectedValue(
      new CommandInterceptorError('Blocked', { status: 422, body: { error: 'Blocked', missingFields: ['vatId'] } }),
    )

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ error: 'Blocked', missingFields: ['vatId'] })
  })

  it('POST command route keeps the generic 500 when the interceptor status is outside 4xx/5xx', async () => {
    // A status the Response constructor would reject (or that would report a block as success)
    // must not escape handleError as a RangeError — it falls back to the generic 500 instead.
    commandBus.execute.mockRejectedValue(
      Object.assign(new CommandInterceptorError('Blocked'), { status: 600, body: { error: 'Blocked' } }),
    )

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({
      error: 'Internal server error',
      message: 'Something went wrong. Please try again later.',
      requestId: expect.any(String),
      code: 'INTERNAL_ERROR',
    })
  })

  // Issue #5727 — a command that raises CrudHttpError with a raw i18n key (rather than an
  // already-translated message) must not leak that key verbatim; handleError() routes it
  // through the resolved translate() before responding.
  it('POST command route translates a raw i18n key on a CrudHttpError body instead of forwarding it verbatim', async () => {
    mockTranslate.mockImplementationOnce((key: string, fallback?: string) =>
      key === 'some_module.errors.lineLocked' ? 'This line is locked.' : (fallback ?? key),
    )
    commandBus.execute.mockRejectedValue(new CrudHttpError(400, { error: 'some_module.errors.lineLocked' }))

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'This line is locked.' })
    expect(mockTranslate).toHaveBeenCalledWith('some_module.errors.lineLocked', 'some_module.errors.lineLocked')
  })

  it('POST command route preserves other CrudHttpError body fields alongside the translated error', async () => {
    mockTranslate.mockImplementationOnce((key: string, fallback?: string) =>
      key === 'some_module.errors.conflict' ? 'A conflicting record already exists.' : (fallback ?? key),
    )
    commandBus.execute.mockRejectedValue(
      new CrudHttpError(409, { error: 'some_module.errors.conflict', conflictingId: 'todo-9' }),
    )

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({
      error: 'A conflicting record already exists.',
      conflictingId: 'todo-9',
    })
  })

  it('POST command route forwards CrudHttpError headers such as Retry-After on a 503', async () => {
    commandBus.execute.mockRejectedValue(
      new CrudHttpError(503, { error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' }, {
        headers: { 'Retry-After': '30' },
      }),
    )

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('30')
    await expect(res.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
  })

  it('returns a generic 503 when an encrypted write cannot re-seal a stored value', async () => {
    mockTranslate.mockImplementationOnce(() => 'Service temporarily unavailable')
    commandBus.execute.mockRejectedValue(
      new TenantDataEncryptionError(TenantDataEncryptionErrorCode.WRONG_KEY, '[internal] Could not re-seal the value'),
    )

    const res = await postInterceptorErrorRequest(interceptorErrorRoute())

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toEqual({
      error: 'Service temporarily unavailable',
      code: 'ENCRYPTION_UNAVAILABLE',
    })
  })

  // `translateZodIssues` (factory.ts) is the opt-in mechanism that routes a `.refine()`/
  // `superRefine` issue's message through the resolved translate() when the issue's `params`
  // carries `i18nKey`/`i18nFallback` (see `ledger/data/validators.ts` for the first real schema
  // to use it, and "Zod .refine()/superRefine messages" in packages/shared/AGENTS.md). Shipped
  // with no direct test — these two cases cover the opt-in behavior itself and its explicit
  // non-goal: every issue without an `i18nKey` (including zod's own built-in messages) must
  // keep flowing through unchanged.
  describe('translateZodIssues opt-in convention (i18nKey/i18nFallback on a .refine() issue)', () => {
    const i18nRefineSchema = z.object({ amount: z.string() }).refine(
      (input) => /^\d+$/.test(input.amount),
      {
        message: 'Amount must be a whole number.',
        params: { i18nKey: 'example.errors.amountNotWhole', i18nFallback: 'Amount must be a whole number.' },
      },
    )

    const i18nRefineRoute = () => makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        create: {
          commandId: 'example.todo.create',
          schema: i18nRefineSchema,
          response: () => ({ ok: true }),
        },
      },
    })

    const postI18nRefineRequest = (route: ReturnType<typeof i18nRefineRoute>, body: unknown) => route.POST(
      new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }),
    )

    it('translates a .refine() issue that opted in via params.i18nKey/i18nFallback', async () => {
      mockTranslate.mockImplementation((key: string, fallback?: string) =>
        key === 'example.errors.amountNotWhole' ? 'Kwota musi być liczbą całkowitą.' : (fallback ?? key),
      )

      const res = await postI18nRefineRequest(i18nRefineRoute(), { amount: '12.5' })

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('Invalid input')
      expect(body.details).toEqual([
        expect.objectContaining({ path: [], message: 'Kwota musi być liczbą całkowitą.' }),
      ])
      expect(mockTranslate).toHaveBeenCalledWith('errors.invalid_input', 'Invalid input')
      expect(mockTranslate).toHaveBeenCalledWith('example.errors.amountNotWhole', 'Amount must be a whole number.')
      expect(mockResolveTranslations).toHaveBeenCalledTimes(1)
    })

    it('leaves an issue with no i18nKey exactly as it was, so every schema that has not opted in keeps its verbatim message', async () => {
      const res = await postI18nRefineRequest(i18nRefineRoute(), {})

      expect(res.status).toBe(400)
      const body = await res.json()
      // The schema's own base type check (a missing required `amount`) fails before the
      // `.refine()` even runs, and carries no `params.i18nKey` — `translateZodIssues` must
      // pass it through untouched. Only the generic envelope message is translated.
      expect(body.details).toEqual([
        expect.objectContaining({ path: ['amount'], message: 'Invalid input: expected string, received undefined' }),
      ])
      expect(mockTranslate).toHaveBeenCalledTimes(1)
      expect(mockTranslate).toHaveBeenCalledWith('errors.invalid_input', 'Invalid input')
    })
  })

  describe('generic error bodies follow the request locale', () => {
    const germanErrors: Record<string, string> = {
      'errors.invalid_input': 'Ungültige Eingabe',
      'api.errors.databaseUnavailable': 'Dienst vorübergehend nicht verfügbar',
      'api.errors.foreignKeyViolation': 'Der Datensatz wird noch von anderen Daten referenziert oder verweist auf einen nicht vorhandenen Datensatz',
      'api.errors.internal': 'Interner Serverfehler',
      'api.errors.internalMessage': 'Etwas ist schiefgelaufen. Bitte versuchen Sie es später erneut.',
    }

    beforeEach(() => {
      mockTranslate.mockImplementation((key: string, fallback?: string) => germanErrors[key] ?? fallback ?? key)
    })

    afterEach(() => {
      mockTranslate.mockImplementation((key: string, fallback?: string) => fallback ?? key)
    })

    it('translates the 400 validation error', async () => {
      const res = await interceptorErrorRoute().POST(new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({ title: '' }),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('Ungültige Eingabe')
      expect(Array.isArray(body.details)).toBe(true)
      expect(mockTranslate).toHaveBeenCalledWith('errors.invalid_input', 'Invalid input')
    })

    it('translates the 503 transient database error', async () => {
      commandBus.execute.mockRejectedValue(Object.assign(new Error('sorry, too many clients already'), { code: '53300' }))

      const res = await postInterceptorErrorRequest(interceptorErrorRoute())

      expect(res.status).toBe(503)
      await expect(res.json()).resolves.toEqual({
        error: 'Dienst vorübergehend nicht verfügbar',
        code: 'DATABASE_UNAVAILABLE',
        requestId: expect.any(String),
      })
      expect(mockTranslate).toHaveBeenCalledWith('api.errors.databaseUnavailable', 'Service temporarily unavailable')
    })

    it('translates the 409 foreign key violation', async () => {
      commandBus.execute.mockRejectedValue(Object.assign(new Error('violates foreign key constraint'), { code: '23503' }))

      const res = await postInterceptorErrorRequest(interceptorErrorRoute())

      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toEqual({
        error: 'Der Datensatz wird noch von anderen Daten referenziert oder verweist auf einen nicht vorhandenen Datensatz',
        code: 'FOREIGN_KEY_VIOLATION',
        requestId: expect.any(String),
      })
      expect(mockTranslate).toHaveBeenCalledWith(
        'api.errors.foreignKeyViolation',
        'The record is still referenced by other data, or references a record that does not exist',
      )
    })

    it('translates the generic 500 error and message', async () => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postInterceptorErrorRequest(interceptorErrorRoute())

      expect(res.status).toBe(500)
      await expect(res.json()).resolves.toEqual({
        error: 'Interner Serverfehler',
        message: 'Etwas ist schiefgelaufen. Bitte versuchen Sie es später erneut.',
        requestId: expect.any(String),
        code: 'INTERNAL_ERROR',
      })
      expect(mockTranslate).toHaveBeenCalledWith('api.errors.internal', 'Internal server error')
      expect(mockTranslate).toHaveBeenCalledWith('api.errors.internalMessage', 'Something went wrong. Please try again later.')
    })
  })

  // Issue #5608 — a generic 500 must carry a requestId the client/support can cite, and
  // that same id must appear on the server log line so the two can be correlated.
  describe('generic 500 requestId correlation', () => {
    const logRecords: LoggerExtensionRecord[] = []
    const reportError = jest.fn()

    const postWithRequestId = (requestId: string) => interceptorErrorRoute().POST(
      new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({ title: 'A' }),
        headers: { 'content-type': 'application/json', 'x-request-id': requestId },
      }),
    )

    beforeEach(() => {
      logRecords.length = 0
      reportError.mockClear()
      registerLoggerExtension({ emit: (record) => logRecords.push(record) })
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        recordHttpDuration: () => {},
        reportError,
        shutdown: async () => {},
      } satisfies TelemetryRuntime)
    })

    afterEach(() => {
      resetLoggerExtension()
      resetTelemetryRuntime()
    })

    it('includes a requestId in the body that matches the server log line', async () => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postInterceptorErrorRequest(interceptorErrorRoute())
      const body = await res.json()

      expect(res.status).toBe(500)
      expect(typeof body.requestId).toBe('string')
      expect(body.requestId.length).toBeGreaterThan(0)

      const logRecord = logRecords.find((record) => record.message === 'Unexpected CRUD error')
      expect(logRecord?.fields.requestId).toBe(body.requestId)
    })

    it('echoes the requestId on an x-request-id response header', async () => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postInterceptorErrorRequest(interceptorErrorRoute())
      const body = await res.json()

      expect(res.headers.get('x-request-id')).toBe(body.requestId)
    })

    it('reuses an inbound x-request-id header instead of generating a new one', async () => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postWithRequestId('req-fixed-123')
      const body = await res.json()

      expect(res.status).toBe(500)
      expect(body.requestId).toBe('req-fixed-123')
      const logRecord = logRecords.find((record) => record.message === 'Unexpected CRUD error')
      expect(logRecord?.fields.requestId).toBe('req-fixed-123')
    })

    // `Headers.get()` returns '' for an empty or whitespace-only header, which a plain
    // `?? randomUUID()` would hand straight through as a blank correlation id.
    it.each([
      ['an empty inbound header', ''],
      ['a whitespace-only inbound header', '   '],
    ])('generates a fresh id for %s', async (_label, inbound) => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postWithRequestId(inbound)
      const body = await res.json()

      expect(res.status).toBe(500)
      expect(typeof body.requestId).toBe('string')
      expect(body.requestId.length).toBeGreaterThan(0)
      const logRecord = logRecords.find((record) => record.message === 'Unexpected CRUD error')
      expect(logRecord?.fields.requestId).toBe(body.requestId)
    })

    // A caller-controlled id lands verbatim in the unquoted `key=value` log line, so an
    // over-long one or one carrying spaces/`=` is discarded rather than echoed.
    it.each([
      ['a value carrying log-field separators', 'a=1 tenantId=victim'],
      ['an over-long value', 'x'.repeat(129)],
    ])('discards %s in favor of a generated id', async (_label, inbound) => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postWithRequestId(inbound)
      const body = await res.json()

      expect(res.status).toBe(500)
      expect(body.requestId).not.toBe(inbound)
      expect(body.requestId).toMatch(/^[A-Za-z0-9-]{36}$/)
    })

    it('reports the error to telemetry with the same requestId and a groupable code', async () => {
      commandBus.execute.mockRejectedValue(new Error('boom'))

      const res = await postWithRequestId('req-fixed-123')
      const body = await res.json()

      expect(body.requestId).toBe('req-fixed-123')
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        {
          module: 'crud',
          code: 'crud.internal_error',
          attributes: { requestId: 'req-fixed-123', errorName: 'Error', code: 'INTERNAL_ERROR', pgCode: undefined },
        },
      )
    })

    // The 422 interceptor-rejection branch deliberately stays outside this change (issue
    // #5608) — lock that in so a later refactor cannot quietly widen the correlation id
    // across every branch. The 503 transient-DB branch gained requestId/code separately.
    it('leaves the interceptor-rejection branch without a requestId', async () => {
      commandBus.execute.mockRejectedValue(
        new CommandInterceptorError('Missing required fields: VAT id', { status: 422 }),
      )

      const res = await postWithRequestId('req-fixed-123')

      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toEqual({ error: 'Missing required fields: VAT id' })
      expect(res.headers.get('x-request-id')).toBeNull()
    })
  })

  it('POST command route falls back to the response payload id for guard afterSuccess', async () => {
    commandBus.execute.mockResolvedValue({ result: { lineId: 'line-42' }, logEntry: { id: 'log-1' } })
    const guardAfterSuccess = jest.fn(async () => {})
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.after-command-create',
      targetEntity: 'example.todo',
      operations: ['create'],
      validate: async (_input: any) => ({ ok: true, shouldRunAfterSuccess: true }),
      afterSuccess: guardAfterSuccess,
    }] }])
    const commandRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        create: {
          commandId: 'example.todo.create',
          schema: createSchema,
          response: ({ result }: any) => ({ id: result.lineId }),
        },
      },
    })

    const res = await commandRoute.POST(new Request('http://x/api/example/todos/command', {
      method: 'POST',
      body: JSON.stringify({ title: 'A' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(201)
    expect(guardAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'line-42',
      operation: 'create',
    }))
  })

  // Commands whose mapInput wraps the payload (e.g. `{ body }`) null the factory
  // candidateId and thereby OPT OUT of row-level mutation guards, leaving the
  // command-level optimistic-lock check as the sole guard — a documented contract
  // (apps/docs/docs/framework/data-integrity/concurrency-locking.mdx) that sales
  // line/adjustment routes rely on.
  it('PUT command route without a top-level id keeps the documented row-level guard opt-out', async () => {
    crudMutationGuardService = {
      validateMutation: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: false }),
      afterMutationSuccess: jest.fn().mockResolvedValue(undefined),
    }
    const guardValidate = jest.fn(async (_input: any) => ({ ok: false, status: 409, message: 'must not run' }))
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.idless-update-opt-out',
      targetEntity: 'example.todo',
      operations: ['update'],
      validate: guardValidate,
    }] }])
    const commandRoute = makeCrudRoute({
      metadata: { PUT: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        update: {
          commandId: 'example.todo.update',
          schema: z.object({ title: z.string() }),
          mapInput: ({ parsed }: any) => ({ body: parsed }),
          response: () => ({ ok: true }),
        },
      },
    })

    const res = await commandRoute.PUT(new Request('http://x/api/example/todos/command', {
      method: 'PUT',
      body: JSON.stringify({ title: 'nested id shape' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(200)
    expect(guardValidate).not.toHaveBeenCalled()
    expect(crudMutationGuardService.validateMutation).not.toHaveBeenCalled()
    expect(commandBus.execute).toHaveBeenCalledWith('example.todo.update', expect.anything())
  })

  // The write guard: a PUT must apply a field or refuse it, never accept it and
  // drop it behind a 200. List endpoints across the framework emit snake_case
  // while write schemas declare camelCase, so a caller round-tripping a record it
  // just read used to write nothing and be told it succeeded.
  describe('write guard', () => {
    let todo: Rec

    beforeEach(async () => {
      todo = em.create(Todo, { title: 'before', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
      todo.id = '123e4567-e89b-12d3-a456-4266141740aa'
      await em.persist(todo).flush()
    })

    const guardedUpdateSchema = z.object({ id: z.string(), title: z.string().optional(), isDone: z.boolean().optional() })
    const guardedRoute = (writeGuard?: CrudWriteGuardConfig) => makeCrudRoute<never, z.infer<typeof guardedUpdateSchema>>({
      metadata: { PUT: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      writeGuard,
      update: {
        schema: guardedUpdateSchema,
        applyToEntity: (entity, input) => {
          if (input.title !== undefined) (entity as Rec).title = input.title
          if (input.isDone !== undefined) (entity as Rec).isDone = input.isDone
        },
      },
    })

    const put = (route: ReturnType<typeof makeCrudRoute>, body: Record<string, unknown>) => route.PUT(new Request('http://x/api/example/todos', {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }))

    it('applies a snake_case key the schema declares in camelCase', async () => {
      const res = await put(guardedRoute(), { id: todo.id, is_done: true })
      expect(res.status).toBe(200)
      expect(await res.json()).not.toHaveProperty('ignoredFields')
      const saved = await em.getRepository(Todo).findOne({ id: todo.id, tenantId: defaultTenantId })
      expect(saved?.isDone).toBe(true)
    })

    it('names a key it will not write instead of answering a bare success', async () => {
      const res = await put(guardedRoute(), { id: todo.id, title: 'kept', no_such_field: 'x' })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ ignoredFields: [{ key: 'no_such_field', reason: 'unknown' }] })
      const saved = await em.getRepository(Todo).findOne({ id: todo.id, tenantId: defaultTenantId })
      expect(saved?.title).toBe('kept')
    })

    it('rejects destructive null aliases before the ORM write callback', async () => {
      const updateSchema = z.object({ id: z.string(), priorityScore: z.coerce.number().optional() })
      const applyToEntity = jest.fn()
      const route = makeCrudRoute<never, z.infer<typeof updateSchema>>({
        metadata: { PUT: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        update: { schema: updateSchema, applyToEntity },
      })
      const response = await put(route, { id: todo.id, priority_score: null })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ fields: ['priority_score'] })
      expect(applyToEntity).not.toHaveBeenCalled()
      expect(await em.getRepository(Todo).findOne({ id: todo.id, tenantId: defaultTenantId }))
        .toMatchObject({ title: 'before' })
    })

    it('rejects an unknown key outright when the route opts into strictness', async () => {
      const res = await put(guardedRoute({ rejectUnknownFields: true }), { id: todo.id, no_such_field: 'x' })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ fields: ['no_such_field'] })
    })

    it('surfaces the report on a command-backed update response', async () => {
      commandBus.execute.mockResolvedValue({ result: { id: todo.id }, logEntry: { id: 'log-1' } })
      const commandSchema = z.object({ id: z.string(), title: z.string().optional() })
      const route = makeCrudRoute({
        metadata: { PUT: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        actions: {
          update: {
            commandId: 'example.todo.update',
            schema: z.unknown(),
            mapInput: ({ raw, ctx }) => {
              const parsed = parseScopedCommandInput(commandSchema, raw ?? {}, ctx, mockTranslate)
              const { base, custom } = splitCustomFieldPayload(parsed)
              return Object.keys(custom).length ? { ...base, customFields: custom } : base
            },
            response: () => ({ ok: true }),
          },
        },
      })

      const res = await put(route, { id: todo.id, title: 'kept', no_such_field: 'x', cf_priority: 5 })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        ignoredFields: [{ key: 'no_such_field', reason: 'unknown' }],
      })
    })

    it('surfaces the report on a command-backed create response', async () => {
      commandBus.execute.mockResolvedValue({ result: { id: 'todo-cmd-1' }, logEntry: { id: 'log-1' } })
      const commandSchema = z.object({ title: z.string() })
      const route = makeCrudRoute({
        metadata: { POST: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        actions: {
          create: {
            commandId: 'example.todo.create',
            schema: z.unknown(),
            mapInput: ({ raw, ctx }) => parseScopedCommandInput(commandSchema, raw ?? {}, ctx, mockTranslate),
            response: () => ({ id: 'todo-cmd-1' }),
          },
        },
      })

      const res = await route.POST(new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({ title: 'A', no_such_field: 'x' }),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBe(201)
      expect(await res.json()).toEqual({
        id: 'todo-cmd-1',
        ignoredFields: [{ key: 'no_such_field', reason: 'unknown' }],
      })
    })

    it('still accepts an immutable field on create', async () => {
      const createSchema = z.object({ title: z.string() })
      const route = makeCrudRoute<z.infer<typeof createSchema>>({
        metadata: { POST: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        writeGuard: { immutableFields: ['title'] },
        create: {
          schema: createSchema,
          mapToEntity: (input) => ({ title: input.title }),
        },
      })
      const res = await route.POST(new Request('http://x/api/example/todos', {
        method: 'POST',
        body: JSON.stringify({ title: 'set at creation' }),
        headers: { 'content-type': 'application/json' },
      }))
      expect(res.status).toBe(201)
    })

    it('rejects a field the route declares immutable', async () => {
      const res = await put(guardedRoute({ immutableFields: ['title'] }), { id: todo.id, title: 'nope' })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ fields: ['title'] })
    })

    it.each([
      { key: 'conflicting_field', body: { isDone: true, is_done: false }, config: undefined },
      { key: 'immutable_field', body: { title: 'changed' }, config: { immutableFields: ['title'] } },
      { key: 'unknown_field', body: { made_up: true }, config: { rejectUnknownFields: true } },
    ])('resolves the runtime translator for ORM $key errors', async ({ key, body, config }) => {
      mockTranslate.mockImplementation((messageKey: string, fallback?: string) =>
        messageKey === `errors.write_guard.${key}` ? `localized:${key}` : fallback ?? messageKey)
      try {
        const response = await put(guardedRoute(config), { id: todo.id, ...body })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: `localized:${key}` })
      } finally {
        mockTranslate.mockImplementation((messageKey: string, fallback?: string) => fallback ?? messageKey)
      }
    })

    it('refuses to guess when both spellings arrive with different values', async () => {
      const res = await put(guardedRoute(), { id: todo.id, isDone: true, is_done: false })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ fields: ['is_done'] })
    })

    it('leaves custom-field keys alone rather than reporting them as ignored', async () => {
      const res = await put(guardedRoute(), { id: todo.id, title: 'x', cf_priority: 5 })
      expect(res.status).toBe(200)
      expect(await res.json()).not.toHaveProperty('ignoredFields')
    })
  })

  it('DELETE command route without any id keeps the documented row-level guard opt-out', async () => {
    const guardValidate = jest.fn(async (_input: any) => ({ ok: false, status: 403, message: 'must not run' }))
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.idless-delete-opt-out',
      targetEntity: 'example.todo',
      operations: ['delete'],
      validate: guardValidate,
    }] }])
    const commandRoute = makeCrudRoute({
      metadata: { DELETE: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        delete: {
          commandId: 'example.todo.delete',
          schema: z.any(),
          response: () => ({ ok: true }),
        },
      },
    })

    const res = await commandRoute.DELETE(new Request('http://x/api/example/todos/command', {
      method: 'DELETE',
      body: JSON.stringify({}),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(200)
    expect(guardValidate).not.toHaveBeenCalled()
    expect(commandBus.execute).toHaveBeenCalledWith('example.todo.delete', expect.anything())
  })

  describe('command action routes carry after-interceptor response headers', () => {
    const headerInterceptor = (methods: Array<'POST' | 'PUT' | 'DELETE'>) => registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.todo.command.header',
            targetRoute: 'example/todos/command',
            methods,
            async after() {
              return { headers: { 'x-correlation-id': 'c-1' } }
            },
          },
        ],
      },
    ])

    it('POST create success response carries the header', async () => {
      headerInterceptor(['POST'])
      const commandRoute = makeCrudRoute({
        metadata: { POST: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        actions: {
          create: { commandId: 'example.todo.create', schema: createSchema, response: () => ({ ok: true }) },
        },
      })

      const res = await commandRoute.POST(new Request('http://x/api/example/todos/command', {
        method: 'POST',
        body: JSON.stringify({ title: 'A' }),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBe(201)
      expect(res.headers.get('x-correlation-id')).toBe('c-1')
    })

    it('PUT update success response carries the header', async () => {
      headerInterceptor(['PUT'])
      const commandRoute = makeCrudRoute({
        metadata: { PUT: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        actions: {
          update: {
            commandId: 'example.todo.update',
            schema: z.object({ title: z.string() }),
            mapInput: ({ parsed }: any) => ({ body: parsed }),
            response: () => ({ ok: true }),
          },
        },
      })

      const res = await commandRoute.PUT(new Request('http://x/api/example/todos/command', {
        method: 'PUT',
        body: JSON.stringify({ title: 'B' }),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBe(200)
      expect(res.headers.get('x-correlation-id')).toBe('c-1')
    })

    it('DELETE success response carries the header', async () => {
      headerInterceptor(['DELETE'])
      const commandRoute = makeCrudRoute({
        metadata: { DELETE: { requireAuth: true } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: 'example.todo' },
        actions: {
          delete: { commandId: 'example.todo.delete', schema: z.any(), response: () => ({ ok: true }) },
        },
      })

      const res = await commandRoute.DELETE(new Request('http://x/api/example/todos/command', {
        method: 'DELETE',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      }))

      expect(res.status).toBe(200)
      expect(res.headers.get('x-correlation-id')).toBe('c-1')
    })
  })

  it('GET list success response carries after-interceptor headers', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.list-header',
            targetRoute: 'example/todos',
            methods: ['GET'],
            async after() {
              return { headers: { 'x-correlation-id': 'list-1' } }
            },
          },
        ],
      },
    ])

    const res = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-correlation-id')).toBe('list-1')
  })

  it('legacy non-command create success response carries after-interceptor headers', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.create-header',
            targetRoute: 'example/todos',
            methods: ['POST'],
            async after() {
              return { headers: { 'x-correlation-id': 'create-1' } }
            },
          },
        ],
      },
    ])

    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Header item', is_done: false }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(201)
    expect(res.headers.get('x-correlation-id')).toBe('create-1')
  })

  it('keeps request admission at the dispatcher and runs only route hooks inside a real CRUD handler', async () => {
    const requestAdmission = jest.fn(async () => ({ ok: false, statusCode: 403 }))
    const routeAdmission = jest.fn(async () => ({ ok: true }))
    registerApiInterceptors([{ moduleId: 'example', interceptors: [
      { id: 'example.request', targetRoute: '*', scope: 'request', methods: ['GET'], before: requestAdmission },
      { id: 'example.route', targetRoute: '*', methods: ['GET'], before: routeAdmission },
    ] }])

    const response = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(response.status).toBe(200)
    expect(routeAdmission).toHaveBeenCalledTimes(1)
    expect(requestAdmission).not.toHaveBeenCalled()
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
  })

  it('POST is blocked by interceptor before hook', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.block-title',
            targetRoute: 'example/todos',
            methods: ['POST'],
            async before(request) {
              const title = request.body?.title
              if (typeof title === 'string' && title.includes('BLOCKED')) {
                return { ok: false, statusCode: 422, message: 'Blocked by interceptor', code: 'TITLE_BLOCKED' }
              }
              return { ok: true }
            },
          },
        ],
      },
    ])

    const res = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'BLOCKED item', is_done: false }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(res.status).toBe(422)
    const payload = await res.json()
    expect(payload).toMatchObject({
      error: 'Blocked by interceptor',
      code: 'TITLE_BLOCKED',
      interceptorId: 'example.block-title',
    })
  })

  it('GET response is augmented by interceptor after hook', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.add-response-flag',
            targetRoute: 'example/todos',
            methods: ['GET'],
            async after(_request, response) {
              return {
                merge: {
                  _interceptor: {
                    ok: true,
                    count: Array.isArray(response.body.items) ? response.body.items.length : 0,
                  },
                },
              }
            },
          },
        ],
      },
    ])

    const res = await route.GET(new Request('http://x/api/example/todos?page=1&pageSize=10&sortField=id&sortDir=asc'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body._interceptor).toEqual({ ok: true, count: 1 })
  })

  it('preserves exact and prefix interceptor identity through cloned and reconstructed aliases', async () => {
    const beforeCalls: string[] = []
    const afterCalls: string[] = []
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.canonical-prefix-policy',
            targetRoute: 'example/*',
            methods: ['GET', 'POST'],
            priority: 100,
            async before(request) {
              beforeCalls.push(`prefix:${request.url}`)
              return { ok: true }
            },
            async after(request) {
              afterCalls.push(`prefix:${request.url}`)
              return { merge: { canonicalPrefixPolicyApplied: true } }
            },
          },
          {
            id: 'example.canonical-route-policy',
            targetRoute: 'example/todos',
            methods: ['GET', 'POST'],
            async before(request) {
              beforeCalls.push(`exact:${request.url}`)
              if (request.method === 'POST') {
                return { ok: false, statusCode: 451, message: 'Denied by canonical policy' }
              }
              return { ok: true }
            },
            async after(request) {
              afterCalls.push(`exact:${request.url}`)
              return { merge: { canonicalPolicyApplied: true } }
            },
          },
        ],
      },
    ])

    const manifest: ApiRouteManifestEntry[] = [{
      moduleId: 'example',
      kind: 'route-file',
      path: '/example/todos',
      methods: ['GET', 'POST'],
      load: async () => ({}),
    }]
    const aliases = [
      { urlPath: '/api/example/todos', dispatcherPath: '/example/todos', transform: (request: Request) => request },
      { urlPath: '/api/EXAMPLE/TODOS', dispatcherPath: '/EXAMPLE/TODOS', transform: (request: Request) => request.clone() },
      { urlPath: '/api/%65xample/%74odos', dispatcherPath: '/example/todos', transform: (request: Request) => new Request(request.url, request) },
    ]

    for (const alias of aliases) {
      const postRequest = new Request(`http://x${alias.urlPath}?source=alias`, {
        method: 'POST',
        body: JSON.stringify({ title: 'Must not be created' }),
        headers: { 'content-type': 'application/json' },
      })
      expect(findApiRouteManifestMatch(manifest, 'POST', alias.dispatcherPath, postRequest)).toBeDefined()
      const denied = await route.POST(alias.transform(postRequest))
      expect(denied.status).toBe(451)
      await expect(denied.json()).resolves.toMatchObject({ error: 'Denied by canonical policy' })

      const getRequest = new Request(`http://x${alias.urlPath}?page=1&pageSize=10`)
      expect(findApiRouteManifestMatch(manifest, 'GET', alias.dispatcherPath, getRequest)).toBeDefined()
      const allowed = await route.GET(alias.transform(getRequest))
      expect(allowed.status).toBe(200)
      await expect(allowed.json()).resolves.toMatchObject({
        canonicalPolicyApplied: true,
        canonicalPrefixPolicyApplied: true,
      })
    }

    expect(beforeCalls).toHaveLength(12)
    expect(afterCalls).toHaveLength(6)
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  it('fails a malformed unbound request before interceptor selection or mutation', async () => {
    const before = jest.fn(async () => ({ ok: true }))
    registerApiInterceptors([{
      moduleId: 'example',
      interceptors: [{
        id: 'example.malformed-path-probe',
        targetRoute: 'example/*',
        methods: ['POST'],
        before,
      }],
    }])

    const response = await route.POST(new Request('http://x/api/example/%ZZ', {
      method: 'POST',
      body: JSON.stringify({ title: 'Must not be created' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(response.status).toBe(400)
    expect(before).not.toHaveBeenCalled()
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  it('fails closed for an attacker-supplied route identity header', async () => {
    const before = jest.fn(async () => ({ ok: true }))
    registerApiInterceptors([{
      moduleId: 'example',
      interceptors: [{
        id: 'example.forged-identity-probe',
        targetRoute: 'example/*',
        methods: ['POST'],
        before,
      }],
    }])

    const response = await route.POST(new Request('http://x/api/example/todos', {
      method: 'POST',
      body: JSON.stringify({ title: 'Must not be created' }),
      headers: {
        'content-type': 'application/json',
        'x-open-mercato-route-identity': 'attacker-controlled',
      },
    }))

    expect(response.status).toBe(400)
    expect(before).not.toHaveBeenCalled()
    expect(mockDataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  // The command DELETE path used to hand before-interceptors the body only, so a
  // guard reading `?id=` saw nothing to object to and the delete went through
  // with a 200 (issue #4842).
  it('DELETE command route passes the query id to interceptor before hooks', async () => {
    const lockedId = '123e4567-e89b-12d3-a456-426614174010'
    const seenQueries: Array<Record<string, unknown> | undefined> = []
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.block-locked-delete',
            targetRoute: 'example/todos/command',
            methods: ['DELETE'],
            async before(request) {
              seenQueries.push(request.query)
              const queryId = request.query?.id
              if (typeof queryId === 'string' && queryId === lockedId) {
                return { ok: false, statusCode: 409, message: 'Record is locked' }
              }
              return { ok: true }
            },
          },
        ],
      },
    ])
    const commandRoute = makeCrudRoute({
      metadata: { DELETE: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      actions: {
        delete: {
          commandId: 'example.todo.delete',
          schema: z.any(),
          response: () => ({ ok: true }),
        },
      },
    })

    const res = await commandRoute.DELETE(new Request(`http://x/api/example/todos/command?id=${lockedId}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
      headers: { 'content-type': 'application/json' },
    }))

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'Record is locked' })
    expect(seenQueries).toEqual([{ id: lockedId }])
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('drops reserved prototype extension headers in applyInterceptorsBefore while keeping valid headers and subsequent requests healthy (#10331)', async () => {
    const seenExtensionHeaders: Array<Record<string, Record<string, string>> | undefined> = []
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.inspect-extension-headers',
            targetRoute: 'example/todos',
            methods: ['GET'],
            async before(_request, context) {
              seenExtensionHeaders.push(context.extensionHeaders)
              return { ok: true }
            },
          },
        ],
      },
    ])

    const route = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: 'example.todo' },
      list: { schema: z.object({}).passthrough() as any },
    })

    const probeRes = await route.GET(
      new Request('http://x/api/example/todos', {
        method: 'GET',
        headers: {
          'x-om-ext-__proto__-schema': 'evil schema',
          'x-om-ext-constructor-prototype': 'polluted',
          'x-om-ext-prototype-polluted': 'yes',
          'x-om-ext-record_locks-token': 'lock-123',
        },
      }),
    )
    expect(probeRes.status).toBe(200)
    expect(seenExtensionHeaders).toHaveLength(1)
    expect(seenExtensionHeaders[0]).toEqual({ record_locks: { token: 'lock-123' } })
    expect(Object.getPrototypeOf(seenExtensionHeaders[0])).toBeNull()
    expect(Object.getPrototypeOf(seenExtensionHeaders[0]?.record_locks)).toBeNull()
    expect(({} as Record<string, unknown>).schema).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const followUpRes = await route.GET(
      new Request('http://x/api/example/todos', {
        method: 'GET',
        headers: { 'x-om-ext-record_locks-token': 'lock-456' },
      }),
    )
    expect(followUpRes.status).toBe(200)
    expect(seenExtensionHeaders[1]).toEqual({ record_locks: { token: 'lock-456' } })
  })

  it('DELETE route passes the whole query string to interceptor before hooks', async () => {
    const created = em.create(Todo, { title: 'Z', organizationId: defaultOrganizationId, tenantId: defaultTenantId }) as Rec
    created.id = '123e4567-e89b-12d3-a456-426614174011'
    await em.persist(created).flush()
    let seenQuery: Record<string, unknown> | undefined
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.capture-delete-query',
            targetRoute: 'example/todos',
            methods: ['DELETE'],
            async before(request) {
              seenQuery = request.query
              return { ok: true }
            },
          },
        ],
      },
    ])

    const res = await route.DELETE(new Request(`http://x/api/example/todos?id=${created.id}&reason=cleanup`, { method: 'DELETE' }))

    expect(res.status).toBe(200)
    expect(seenQuery).toEqual({ id: created.id, reason: 'cleanup' })
  })
})

describe('CRUD Factory — optimistic-lock auto-registration', () => {
  beforeEach(() => {
    clearOptimisticLockReadersForTests()
  })

  afterAll(() => {
    clearOptimisticLockReadersForTests()
  })

  function makeMinimalRoute(opts: { eventsResource: string; entity: any }) {
    return makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: opts.entity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
      events: { module: opts.eventsResource.split('.')[0], entity: opts.eventsResource.split('.')[1], persistent: false } as any,
      list: { schema: z.object({}).passthrough() as any },
      create: {
        commandId: `${opts.eventsResource}.create`,
        schema: z.object({}).passthrough() as any,
      },
      update: {
        commandId: `${opts.eventsResource}.update`,
        schema: z.object({ id: z.string() }).passthrough() as any,
      },
      del: {
        commandId: `${opts.eventsResource}.delete`,
        schema: z.object({ id: z.string() }).passthrough() as any,
      },
    })
  }

  it('auto-registers a reader for the route resourceKind at factory call time', () => {
    expect(getAllOptimisticLockReaders()).toEqual({})
    makeMinimalRoute({ eventsResource: 'example.todo', entity: Todo })
    const all = getAllOptimisticLockReaders()
    expect(Object.keys(all)).toContain('example.todo')
    expect(typeof all['example.todo']).toBe('function')
  })

  it('does NOT override an existing hand-wired reader (IfAbsent semantics)', () => {
    const handWired = async () => 'hand-wired'
    registerOptimisticLockReaders({ 'example.todo': handWired })
    makeMinimalRoute({ eventsResource: 'example.todo', entity: Todo })
    expect(getAllOptimisticLockReaders()['example.todo']).toBe(handWired)
  })

  it('skips registration when the entity has no resolvable resourceKind', () => {
    expect(getAllOptimisticLockReaders()).toEqual({})
    // Route with no events.module + no command IDs → resourceKind falls back to 'resource'
    makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: Todo },
      list: { schema: z.object({}).passthrough() as any },
    } as any)
    // 'resource' is filtered out by the auto-registration guard
    expect(getAllOptimisticLockReaders()['resource']).toBeUndefined()
  })

  it('the registered reader projects only updatedAt and fails open on schema mismatch', async () => {
    makeMinimalRoute({ eventsResource: 'example.todo', entity: Todo })
    const reader = getAllOptimisticLockReaders()['example.todo']
    expect(reader).toBeDefined()
    let captured: { entity: unknown; filter: Record<string, unknown>; options?: Record<string, unknown> } | null = null
    const fakeEm = {
      async findOne(entity: unknown, filter: Record<string, unknown>, options?: Record<string, unknown>) {
        captured = { entity, filter, options }
        return { updatedAt: new Date('2026-05-26T07:30:00.000Z') }
      },
    } as never
    const out = await reader!(fakeEm, {
      resourceKind: 'example.todo',
      resourceId: 'todo-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(out).toBe('2026-05-26T07:30:00.000Z')
    expect(captured).not.toBeNull()
    expect(captured!.entity).toBe(Todo)
    expect(captured!.filter).toEqual({
      id: 'todo-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      deletedAt: null,
    })
    expect(captured!.options).toEqual({ fields: ['updatedAt'] })

    // Fail-open contract: throwing findOne yields null, not a re-thrown error.
    const throwingEm = {
      async findOne() {
        throw new Error('schema mismatch')
      },
    } as never
    const safe = await reader!(throwingEm, {
      resourceKind: 'example.todo',
      resourceId: 'todo-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(safe).toBeNull()
  })
})

describe('makeCrudRoute transactional write hooks', () => {
  beforeEach(() => {
    db = {}
    idSeq = 1
    mockEventBus.emitEvent.mockReset()
  })

  it('rolls back POST and skips afterCreate when afterCreateInTransaction throws', async () => {
    const afterCreate = jest.fn()
    const afterCreateInTransaction = jest.fn(async (_entity: unknown, ctx: { em: unknown }) => {
      expect(ctx.em).toBe(em)
      throw new CrudHttpError(403, { error: 'Attachment forbidden' })
    })
    const route = makeCrudRoute({
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      create: {
        schema: z.object({ title: z.string() }),
        mapToEntity: (input) => ({ title: input.title }),
      },
      hooks: { afterCreateInTransaction, afterCreate },
    })

    const res = await route.POST(new Request('http://localhost/api/todos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Will roll back' }),
    }))

    expect(res.status).toBe(403)
    expect(Object.keys(db)).toHaveLength(0)
    expect(afterCreateInTransaction).toHaveBeenCalledTimes(1)
    expect(afterCreate).not.toHaveBeenCalled()
  })

  it('rolls back PUT and skips afterUpdate when afterUpdateInTransaction throws', async () => {
    const existingId = '11111111-1111-4111-8111-111111111111'
    db[existingId] = {
      id: existingId,
      organizationId: defaultOrganizationId,
      tenantId: defaultTenantId,
      title: 'Original title',
      deletedAt: null,
    }
    const afterUpdate = jest.fn()
    const afterUpdateInTransaction = jest.fn(async (_entity: unknown, ctx: { em: unknown }) => {
      expect(ctx.em).toBe(em)
      throw new CrudHttpError(403, { error: 'Attachment forbidden' })
    })
    const route = makeCrudRoute({
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      update: {
        schema: z.object({ id: z.string().uuid(), title: z.string() }),
        applyToEntity: (entity, input) => { entity.title = input.title },
      },
      hooks: { afterUpdateInTransaction, afterUpdate },
    })

    const res = await route.PUT(new Request('http://localhost/api/todos', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: existingId, title: 'Updated title' }),
    }))

    expect(res.status).toBe(403)
    expect(db[existingId].title).toBe('Original title')
    expect(afterUpdateInTransaction).toHaveBeenCalledTimes(1)
    expect(afterUpdate).not.toHaveBeenCalled()
  })
})
