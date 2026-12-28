import { createMemoryStrategy } from '@open-mercato/cache'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { z } from 'zod'
import { createModuleEvents, registerEventModuleConfigs } from '../../../modules/events'
import { CommandBus, registerCommand, unregisterCommand } from '../../commands'
import { deserializeOperationMetadata } from '../../commands/operationMetadata'
import { DefaultDataEngine } from '../../data/engine'
import { buildCollectionTags, buildRecordTag } from '../cache'
import { makeCrudRoute } from '../factory'
import { registerApiInterceptors } from '../interceptor-registry'
import { registerMutationGuards } from '../mutation-guard-store'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from '../optimistic-lock-headers'
import { registerSyncSubscribers } from '../sync-subscriber-store'

const tenantId = '123e4567-e89b-12d3-a456-426614174000'
const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherOrganizationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const recordId = 'c0ffee00-cafe-4000-8000-000000000001'
const userId = 'c0ffee00-cafe-4000-8000-000000000002'
const routePath = 'fixture/write-lifecycle'
const resource = 'fixture.record'
const resourceScope = { tenantId, organizationId }
const oldVersion = '2026-12-01T10:00:00.000Z'
const newVersion = '2026-12-01T10:01:00.000Z'
const eventConfig = { module: 'fixture', entity: 'record', persistent: false }
const recordSchema = z.object({ id: z.uuid(), title: z.string() })
const idSchema = recordSchema.pick({ id: true })

const operations = {
  POST: { operation: 'create', before: 'creating', after: 'created', status: 201 },
  PUT: { operation: 'update', before: 'updating', after: 'updated', status: 200 },
  DELETE: { operation: 'delete', before: 'deleting', after: 'deleted', status: 200 },
} as const
const methods = ['POST', 'PUT', 'DELETE'] as const
type Method = typeof methods[number]
type Strategy = 'command' | 'orm'
type Outcome = 'success' | 'guard refusal' | 'response rejection'

let mockContainer: AwilixContainer
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const authenticate = async () => ({ sub: userId, tenantId, orgId: organizationId })
  return { getAuthFromRequest: authenticate, getAuthFromCookies: authenticate }
})
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
    tenantId,
  }),
}))
jest.mock('../../i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

class LifecycleRecord {
  id = recordId
  tenantId = tenantId
  organizationId = organizationId
  title = 'Original'
  updatedAt = oldVersion
}

function createPersistenceFixture(trace: string[], method: Method) {
  let persisted: LifecycleRecord | null = method === 'POST' ? null : new LifecycleRecord()
  let transaction: { pending?: LifecycleRecord | null } | undefined

  function commit(value: LifecycleRecord | null) {
    persisted = value && Object.assign(new LifecycleRecord(), value)
    trace.push('persist')
  }

  function flush(value: LifecycleRecord | null) {
    return async () => {
      if (transaction) transaction.pending = value
      else commit(value)
    }
  }

  const em = {
    create: (_entity: typeof LifecycleRecord, data: Partial<LifecycleRecord>) => Object.assign(new LifecycleRecord(), data),
    findOne: async (_entity: typeof LifecycleRecord, where: {
      id: string
      tenantId?: string
      organizationId?: string | { $in: string[] }
    }) => {
      if (!persisted || persisted.id !== where.id || (where.tenantId && where.tenantId !== persisted.tenantId)) return null
      const organizations = typeof where.organizationId === 'string' ? [where.organizationId] : where.organizationId?.$in
      if (organizations && !organizations.includes(persisted.organizationId)) return null
      return Object.assign(new LifecycleRecord(), persisted)
    },
    persist: (entity: LifecycleRecord) => ({ flush: flush(entity) }),
    remove: () => ({ flush: flush(null) }),
    async transactional<Result>(write: () => Promise<Result>) {
      const state: NonNullable<typeof transaction> = {}
      transaction = state
      try {
        const result = await write()
        if (state.pending !== undefined) commit(state.pending)
        return result
      } finally {
        transaction = undefined
      }
    },
  }
  return { em: em as unknown as EntityManager, read: () => persisted && { ...persisted } }
}

function createFixture(strategy: Strategy, method: Method, outcome: Outcome) {
  const { operation, before, after } = operations[method]
  const trace: string[] = []
  const { em, read } = createPersistenceFixture(trace, method)
  const container = createContainer()
  const dataEngine = new DefaultDataEngine(em, container)
  const cache = createMemoryStrategy()
  const deleteByTags = cache.deleteByTags.bind(cache)
  jest.spyOn(cache, 'deleteByTags').mockImplementation(async (tags) => {
    trace.push('invalidate-cache')
    return deleteByTags(tags)
  })
  const emitEvent = jest.fn(async (name: string, _payload: unknown) => {
    if (name !== 'query_index.coverage.refresh') trace.push(name)
  })
  const commandId = `${resource}.${operation}`
  const log = jest.fn(async (input: Record<string, unknown>) => {
    trace.push('audit-log')
    return { ...input, id: 'action-log', createdAt: newVersion }
  })
  container.register({
    em: asValue(em), cache: asValue(cache), dataEngine: asValue(dataEngine),
    commandBus: asValue(new CommandBus()), eventBus: asValue({ emitEvent }), actionLogService: asValue({ log }),
  })
  mockContainer = container

  const validate = jest.fn(async () => {
    trace.push('guard.validate')
    if (outcome === 'guard refusal') return { ok: false as const, status: 422, message: 'Guard refused' }
    return { ok: true as const, shouldRunAfterSuccess: true, ...(method === 'DELETE' ? {} : { modifiedPayload: { title: 'From guard' } }) }
  })
  const afterSuccess = jest.fn(async () => { trace.push('guard.afterSuccess') })
  registerMutationGuards([{ moduleId: 'fixture', guards: [{
    id: 'fixture.write-guard', targetEntity: resource, operations: [operation], validate, afterSuccess,
  }] }])
  registerSyncSubscribers([
    { metadata: { event: `${resource}.${before}`, sync: true }, handler: async () => { trace.push(`sync.${before}`) } },
    { metadata: { event: `${resource}.${after}`, sync: true }, handler: async () => { trace.push(`sync.${after}`) } },
  ])
  const afterResponses: Array<{ status: number; body: unknown; committed: LifecycleRecord | null }> = []
  registerApiInterceptors([{ moduleId: 'fixture', interceptors: [{
    id: 'fixture.write-interceptor', targetRoute: routePath, methods: [method],
    async before() {
      trace.push('interceptor.before')
      return { ok: true }
    },
    async after(_request, response) {
      trace.push('interceptor.after')
      afterResponses.push({ status: response.statusCode, body: response.body, committed: read() })
      if (outcome === 'response rejection') throw new Error('[internal] Response rejected by fixture')
      return { merge: { intercepted: true }, headers: { 'x-fixture-interceptor': 'observed' } }
    },
  }] }])

  const response = () => {
    trace.push('transform-response')
    return { id: recordId }
  }
  const setTitle = (entity: LifecycleRecord, input: { title: string }) => {
    entity.title = input.title
    entity.updatedAt = newVersion
  }
  const orm = { entity: LifecycleRecord, softDeleteField: null }
  const indexer = { entityType: 'fixture:record' }
  const beforeWrite = () => { trace.push('route.before') }
  const afterWrite = () => { trace.push('route.after') }
  const mapInput = ({ raw }: { raw: unknown }) => {
    trace.push('mapInput')
    const parsed = recordSchema.parse(raw)
    return { ...parsed, title: 'Mapped input' }
  }
  const ormRoute = strategy === 'orm' ? makeCrudRoute({
    orm, indexer, events: eventConfig,
    create: { schema: recordSchema, mapToEntity: (input) => input, response },
    update: { schema: recordSchema, applyToEntity: setTitle, response },
    del: { softDelete: false, response },
    hooks: {
      beforeCreate: beforeWrite, beforeUpdate: beforeWrite, beforeDelete: beforeWrite,
      afterCreate: afterWrite, afterUpdate: afterWrite, afterDelete: afterWrite,
    },
  }) : null
  if (strategy === 'command') {
    registerCommand({
      id: commandId,
      buildLog: () => ({ resourceId: recordId, undoToken: 'test-undo' }),
      async execute(input) {
        const where = { id: recordId, ...resourceScope }
        const entity = method === 'POST'
          ? await dataEngine.createOrmEntity({ entity: LifecycleRecord, data: { ...where, title: recordSchema.parse(input).title } })
          : method === 'PUT'
            ? await dataEngine.updateOrmEntity({ entity: LifecycleRecord, where, apply: (entity) => setTitle(entity, recordSchema.parse(input)) })
            : await dataEngine.deleteOrmEntity({ entity: LifecycleRecord, where, soft: false })
        dataEngine.markOrmEntityChange({ action: after, entity, identifiers: where, events: eventConfig })
        return where
      },
    })
  }
  const route = ormRoute ?? makeCrudRoute({
    orm, indexer, events: eventConfig,
    actions: {
      create: { commandId: `${resource}.create`, schema: recordSchema, mapInput, response },
      update: { commandId: `${resource}.update`, schema: recordSchema, mapInput, response },
      delete: { commandId: `${resource}.delete`, mapInput: ({ parsed }) => {
        trace.push('mapInput')
        return idSchema.parse(parsed.query)
      }, response },
    },
  })
  return { route, read, trace, cache, log, emitEvent, afterResponses, validate, afterSuccess, commandId, container }
}

const initialEnv = process.env.ENABLE_CRUD_API_CACHE
beforeAll(() => {
  process.env.ENABLE_CRUD_API_CACHE = 'true'
  registerEventModuleConfigs([createModuleEvents({
    moduleId: 'fixture',
    events: Object.values(operations).map(({ after }) => ({ id: `${resource}.${after}`, label: after })),
  })])
})
afterAll(() => {
  registerEventModuleConfigs([])
  if (initialEnv === undefined) delete process.env.ENABLE_CRUD_API_CACHE
  else process.env.ENABLE_CRUD_API_CACHE = initialEnv
})
afterEach(async () => {
  registerApiInterceptors([])
  registerMutationGuards([])
  registerSyncSubscribers([])
  for (const { operation } of Object.values(operations)) unregisterCommand(`${resource}.${operation}`)
  await mockContainer?.dispose()
})

function expectedSequence(strategy: Strategy, method: Method) {
  const { before, after } = operations[method]
  const eventSteps = [`${resource}.${after}`, method === 'DELETE' ? 'query_index.delete_one' : 'query_index.upsert_one']
  if (strategy === 'orm') return [
    'interceptor.before', `sync.${before}`, 'route.before', 'guard.validate', 'persist', 'route.after',
    'guard.afterSuccess', `sync.${after}`, ...eventSteps, 'invalidate-cache', 'transform-response', 'interceptor.after',
  ]
  const throughCommand = ['interceptor.before', 'mapInput', `sync.${before}`, 'guard.validate', 'persist', 'audit-log', 'invalidate-cache', ...eventSteps]
  const intercept = ['transform-response', 'interceptor.after']
  return method === 'POST'
    ? [...throughCommand, `sync.${after}`, ...intercept, 'guard.afterSuccess']
    : [...throughCommand, ...intercept, 'guard.afterSuccess', `sync.${after}`]
}

const strategies: Strategy[] = ['command', 'orm']
const outcomes: Outcome[] = ['success', 'guard refusal', 'response rejection']
const cases = strategies.flatMap((strategy) => methods.flatMap((method) => outcomes.map((outcome) => ({ strategy, method, outcome }))))

it.each(cases)('$strategy $method — $outcome', async ({ strategy, method, outcome }) => {
  const fixture = createFixture(strategy, method, outcome)
  const { status, operation, after } = operations[method]
  const initialRow = fixture.read()
  const expectedRow = method === 'DELETE' ? null : {
    ...resourceScope, id: recordId, title: 'From guard', updatedAt: method === 'PUT' ? newVersion : oldVersion,
  }
  const refused = outcome === 'guard refusal'
  const succeeded = outcome === 'success'
  const url = new URL(`http://localhost/api/${routePath}`)
  if (method === 'DELETE') url.searchParams.set('id', recordId)
  const request = new Request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(method === 'PUT' ? { [OPTIMISTIC_LOCK_HEADER_NAME]: oldVersion } : {}),
    },
    body: method === 'DELETE' ? undefined : JSON.stringify({ id: recordId, title: 'Caller input' }),
  })
  const [collectionTag] = buildCollectionTags(resource, tenantId, [organizationId])
  const [otherCollectionTag] = buildCollectionTags(resource, tenantId, [otherOrganizationId])
  await fixture.cache.set('collection', 'cached', { tags: [collectionTag] })
  await fixture.cache.set('record', 'cached', { tags: [buildRecordTag(resource, tenantId, recordId)] })
  await fixture.cache.set('other-organization', 'cached', { tags: [otherCollectionTag] })

  const result = await fixture.route[method](request)

  const completeTrace = expectedSequence(strategy, method)
  const finalStage = refused ? 'guard.validate' : 'interceptor.after'
  expect(fixture.trace).toEqual(succeeded ? completeTrace : completeTrace.slice(0, completeTrace.indexOf(finalStage) + 1))
  expect(result.status).toBe(refused ? 422 : succeeded ? status : 500)
  if (succeeded) expect(await result.json()).toEqual({ id: recordId, intercepted: true })
  else expect(await result.json()).toMatchObject({ error: refused ? 'Guard refused' : 'Internal interceptor error' })
  expect(result.headers.get('x-fixture-interceptor')).toBe(succeeded ? 'observed' : null)
  expect(result.headers.get(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME)).toBe(succeeded && method === 'PUT' ? newVersion : null)
  expect(fixture.read()).toEqual(refused ? initialRow : expectedRow)
  expect(fixture.afterResponses).toEqual(refused ? [] : [{ status, body: { id: recordId }, committed: expectedRow }])
  expect(fixture.validate).toHaveBeenCalledTimes(1)
  expect(fixture.validate).toHaveBeenCalledWith(expect.objectContaining({
    ...resourceScope, operation, resourceId: method === 'POST' ? null : recordId, userId,
    ...(method === 'DELETE' ? {} : { mutationPayload: expect.objectContaining({ title: strategy === 'command' ? 'Mapped input' : 'Caller input' }) }),
  }))
  expect(fixture.afterSuccess).toHaveBeenCalledTimes(succeeded || (strategy === 'orm' && !refused) ? 1 : 0)
  if (fixture.afterSuccess.mock.calls.length) expect(fixture.afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ ...resourceScope, operation, resourceId: recordId, userId }))
  expect(fixture.emitEvent.mock.calls.filter(([name]) => name === `${resource}.${after}`)).toEqual(
    refused ? [] : [[`${resource}.${after}`, { ...resourceScope, id: recordId }, expect.any(Object)]],
  )
  expect(fixture.log).toHaveBeenCalledTimes(strategy === 'command' && !refused ? 1 : 0)
  const operationHeader = result.headers.get('x-om-operation')
  if (strategy === 'command' && succeeded) {
    expect(deserializeOperationMetadata(operationHeader)).toEqual({
      id: 'action-log', undoToken: 'test-undo', commandId: fixture.commandId, resourceKind: resource,
      resourceId: recordId, actionLabel: null, executedAt: newVersion,
    })
  } else {
    expect(operationHeader).toBeNull()
  }
  expect(await fixture.cache.get('collection')).toBe(refused ? 'cached' : null)
  expect(await fixture.cache.get('record')).toBe(refused ? 'cached' : null)
  expect(await fixture.cache.get('other-organization')).toBe('cached')
})
