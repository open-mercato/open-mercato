import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getCommandInterceptorHttpRejection, CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import {
  contactPointCreateResponseSchema, contactPointDeleteResponseSchema, contactPointReconcileResponseSchema,
} from '../../../lib/contactPoints/responseSchemas'
import { GET, POST, PUT, DELETE, metadata, openApi } from '../route'
import { POST as reconcile } from '../reconcile/route'
import { GET as typeOptions } from '../type-options/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveFeatureCheckContext: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({ runRouteMutationGuards: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const tenantId = randomUUID()
const selectedId = randomUUID()
const organizationId = randomUUID()
const entityId = randomUUID()
const id = randomUUID()
const actor = { sub: randomUUID(), orgId: selectedId, tenantId }
const timestamp = '2026-01-01T12:00:00.001Z'
const item = {
  id, entityId, kind: 'email', type: null, typeEntry: null, value: 'primary@example.com', normalizedValue: 'primary@example.com',
  normalizationState: 'valid', isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null,
  createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
}
const changedPoint = { ...item, id: randomUUID(), isPrimary: false, change: 'updated' }
const mutationResult = { entityUpdatedAt: timestamp, changedPoints: [changedPoint], projectionChanged: ['email'] }
const committedReconcile = {
  entityUpdatedAt: timestamp, previousEntityUpdatedAt: '2026-01-01T12:00:00.000Z',
  changedPoints: [changedPoint], projection: { email: item.value, phone: null }, reconciliation: { email: 'reconciled', phone: 'reconciled' },
}

function fixture() {
  const parent: CustomerEntity = Object.assign(new CustomerEntity(), { tenantId, organizationId, id: entityId, kind: 'person' as const, updatedAt: new Date(timestamp) })
  const target = Object.assign(new CustomerContactPoint(), { id, entity: parent, tenantId, organizationId, kind: 'email' as const, updatedAt: new Date(timestamp) })
  const state = { grants: ['customers.*'], parentExists: true, childExists: true, finalInput: {} as Record<string, unknown> }
  const scope = { tenantId, selectedId, allowedIds: [selectedId, organizationId], filterIds: [selectedId, organizationId] }
  jest.mocked(getAuthFromRequest).mockResolvedValue(actor)
  jest.mocked(resolveFeatureCheckContext).mockResolvedValue({ organizationId: selectedId, scope, allowedOrganizationIds: scope.allowedIds })
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, filter) => {
    const row = entity === CustomerEntity && state.parentExists ? parent : entity === CustomerContactPoint && state.childExists ? target : null
    if (!row || typeof filter !== 'object' || !('id' in filter) || row.id !== filter.id) return null
    return row
  })
  let inTransaction = false
  const sequence: string[] = []
  const manager = {
    begin: async () => { inTransaction = true },
    commit: async () => { inTransaction = false; sequence.push('commit') },
    rollback: async () => { inTransaction = false; sequence.push('rollback') },
    flush: jest.fn(), isInTransaction: () => inTransaction,
    transactional: (run: (em: EntityManager) => Promise<Response>) => run(em),
  }
  const em = manager as unknown as EntityManager
  const execute = jest.fn(async (commandId: string, { input, ctx }: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) => {
    await ctx.beforeTransactionalWrite!(em, { ...input, ...state.finalInput })
    sequence.push('write')
    const result = commandId.endsWith('.delete') ? { ...mutationResult, id, deletedAt: timestamp, updatedAt: timestamp }
      : commandId.endsWith('.reconcile') ? committedReconcile : { ...mutationResult, item }
    return {
      result, logEntry: { commandId, id: 'log', undoToken: 'undo', createdAt: new Date(timestamp) },
      ambient: { finalizedResult: () => { expect(inTransaction).toBe(false); return result } },
    }
  })
  const runAfterSuccess = jest.fn(async () => { sequence.push('after') })
  jest.mocked(runRouteMutationGuards).mockResolvedValue({ ok: true, runAfterSuccess })
  const rbac = {
    userHasAllFeatures: jest.fn(async (_user, required: string[]) => hasAllFeatures(required, state.grants)),
    userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _user, required: string[]) => hasAllFeatures(required, state.grants)),
  }
  const container = createContainer().register({ em: asValue(em), commandBus: asValue({ execute }), rbacService: asValue(rbac) })
  jest.mocked(createRequestContainer).mockResolvedValue(container)
  return { state, scope, parent, target, container, execute, runAfterSuccess, sequence, manager, rbac }
}

const cases = {
  list: { run: GET, method: 'GET', query: { entityId } },
  create: { run: POST, method: 'POST', body: { entityId, kind: 'email', value: item.value, isPrimary: true } },
  update: { run: PUT, method: 'PUT', body: { id, isPrimary: true } },
  delete: { run: DELETE, method: 'DELETE', query: { id, entityUpdatedAt: timestamp } },
  reconcile: { run: reconcile, method: 'POST', body: { entityId } },
  options: { run: typeOptions, method: 'GET', query: { entityId } },
} as const
type Route = keyof typeof cases
const allRoutes = Object.keys(cases) as Route[]
const writes = ['create', 'update', 'delete', 'reconcile'] as const
function request(route: Route, opts: { body?: object; query?: Record<string, string>; version?: string } = {}) {
  const spec = cases[route]
  const body = opts.body ?? ('body' in spec ? spec.body : undefined)
  const query = opts.query ?? ('query' in spec ? spec.query : {})
  return new Request('http://localhost/api/customers/contact-points?' + new URLSearchParams(query), {
    method: spec.method, body: body && JSON.stringify(body),
    headers: { ...(body && { 'content-type': 'application/json' }), ...(opts.version && { [OPTIMISTIC_LOCK_HEADER_NAME]: opts.version }) },
  })
}
const originalLock = process.env.OM_OPTIMISTIC_LOCK
beforeEach(() => {
  jest.resetAllMocks()
  delete process.env.OM_OPTIMISTIC_LOCK
})
afterEach(() => {
  if (originalLock === undefined) delete process.env.OM_OPTIMISTIC_LOCK
  else process.env.OM_OPTIMISTIC_LOCK = originalLock
})

describe.each(allRoutes)('%s access sequence', (route) => {
  it('authenticates, then checks features before resolving scope or looking up records', async () => {
    const { state } = fixture()
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null)
    expect((await cases[route].run(request(route))).status).toBe(401)
    const denials = route === 'list' || route === 'options' ? [[]] : [[], ['customers.people.view'], ['customers.people.manage']]
    for (const grants of denials) {
      state.grants = grants
      const response = await cases[route].run(request(route))
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'customers.errors.access_denied' })
    }
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('reuses one request container and its manager through the parent lookup', async () => {
    const { state, container, manager } = fixture()
    state.parentExists = false
    const response = await cases[route].run(request(route, { version: timestamp }))
    expect(response.status).toBe(404)
    expect(createRequestContainer).toHaveBeenCalledTimes(1)
    expect(jest.mocked(resolveFeatureCheckContext).mock.calls[0][0].container).toBe(container)
    expect(jest.mocked(findOneWithDecryption).mock.calls[0][0]).toBe(manager)
  })

  it('uses the auth the dispatcher already resolved instead of authenticating the request again', async () => {
    const { state } = fixture()
    jest.mocked(getAuthFromRequest).mockClear()
    state.grants = []
    expect((await cases[route].run(request(route), { auth: actor })).status).toBe(403)
    expect(resolveFeatureCheckContext).toHaveBeenCalledWith(expect.objectContaining({ auth: actor }))
    expect(getAuthFromRequest).not.toHaveBeenCalled()
  })

  it('falls back to the request auth when an in-process caller passes a context without auth', async () => {
    const { state } = fixture()
    const trusted = { ...actor, sub: 'trusted-runner-user' }
    state.grants = []
    jest.mocked(getAuthFromRequest).mockClear().mockResolvedValueOnce(trusted)
    const runnerContext = { params: {}, auth: undefined }
    expect((await cases[route].run(request(route), runnerContext)).status).toBe(403)
    expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
    expect(resolveFeatureCheckContext).toHaveBeenLastCalledWith(expect.objectContaining({ auth: trusted }))
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null)
    expect((await cases[route].run(request(route), { auth: null })).status).toBe(401)
  })

  it('uses the same 404 for wrong kind permissions, missing or foreign records and empty selection', async () => {
    const { state, parent, target, scope, execute } = fixture()
    state.grants = ['customers.people.*']
    const check = async () => {
      for (const version of [undefined, timestamp]) {
        const response = await cases[route].run(request(route, { version }))
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'customers.contactPoints.errors.notFound' })
      }
    }
    parent.kind = 'company'
    await check()
    parent.kind = 'person'
    state.parentExists = false
    await check()
    state.parentExists = true
    parent.tenantId = randomUUID()
    await check()
    parent.tenantId = tenantId
    parent.deletedAt = new Date(timestamp)
    await check()
    parent.deletedAt = null
    if (route === 'update' || route === 'delete') {
      state.childExists = false
      await check()
      state.childExists = true
      target.tenantId = randomUUID()
      await check()
      target.tenantId = tenantId
      target.organizationId = randomUUID()
      await check()
      target.organizationId = organizationId
    }
    scope.filterIds = [selectedId]
    await check()
    scope.filterIds = []
    await check()
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})

describe.each(writes)('%s write route', (route) => {
  it('guards the addressed resource once, dispatches with the selected scope and runs callbacks after commit', async () => {
    const { execute, scope, runAfterSuccess, sequence } = fixture()
    const req = request(route)
    const response = await cases[route].run(req)
    expect(response.status).toBe(route === 'create' ? 201 : 200)
    const isReconcile = route === 'reconcile'
    const guardId = route === 'create' ? null : isReconcile ? entityId : id
    const payload = route === 'delete' ? cases.delete.query : isReconcile ? { entityId, kinds: ['email', 'phone'] } : cases[route].body
    expect(runRouteMutationGuards).toHaveBeenCalledTimes(1)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      req, auth: expect.objectContaining({ organizationId, tenantId, organizationScope: scope }),
      input: { resourceKind: isReconcile ? 'customers.contact_point_reconcile' : 'customers.contact_point',
        resourceId: guardId, operation: isReconcile ? 'update' : route, mutationPayload: payload },
    }))
    expect(execute).toHaveBeenCalledWith(`customers.contact_points.${route}`, expect.objectContaining({
      input: { ...payload, organizationId, tenantId },
      ctx: expect.objectContaining({ organizationScope: scope, organizationIds: scope.filterIds, selectedOrganizationId: selectedId, request: req }),
    }))
    expect(sequence).toEqual(['write', 'commit', 'after'])
    const resourceId = isReconcile ? entityId : id
    expect(runAfterSuccess).toHaveBeenCalledWith(resourceId)
    const json = await response.json()
    if (isReconcile) {
      expect(contactPointReconcileResponseSchema.parse(json)).toEqual(committedReconcile)
      expect(response.headers.has('x-om-operation')).toBe(false)
    } else {
      expect((route === 'delete' ? contactPointDeleteResponseSchema : contactPointCreateResponseSchema).parse(json)).toMatchObject(mutationResult)
      expect(deserializeOperationMetadata(response.headers.get('x-om-operation'))).toEqual({
        id: 'log', commandId: `customers.contact_points.${route}`, undoToken: 'undo', actionLabel: null,
        resourceKind: 'customers.contact_point', resourceId, executedAt: timestamp,
      })
    }
  })

  it('passes guard rejections through without dispatch or callbacks', async () => {
    const { execute, runAfterSuccess } = fixture()
    const body = { code: 'record_locked', owner: 'other editor' }
    const blocked = Response.json(body, { status: 423 })
    jest.mocked(runRouteMutationGuards).mockResolvedValue({ ok: false, errorBody: body, errorStatus: 423, response: blocked })
    expect(await cases[route].run(request(route))).toBe(blocked)
    expect(execute).not.toHaveBeenCalled()
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })
})

describe('validation and target binding', () => {
  it.each([
    ['create', { ...cases.create.body, organizationId }], ['update', { id, kind: 'phone' }], ['update', { id, entityId }],
    ['delete', { id }], ['reconcile', { entityId, entityUpdatedAt: timestamp }],
    ['reconcile', { entityId, kinds: ['email', 'email'] }], ['reconcile', { entityId, kinds: ['email', 'phone', 'email'] }],
  ] as const)('rejects invalid %s input before guards', async (route, body) => {
    const { execute } = fixture()
    const response = await cases[route].run(request(route, { body }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'Invalid input', details: expect.any(Array) })
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['list', 'entityId'], ['options', 'entityId'], ['delete', 'id'],
  ] as const)('rejects repeated scalar parameters on %s', async (route, key) => {
    const { execute } = fixture()
    const original = request(route)
    const url = new URL(original.url)
    url.searchParams.append(key, id)
    const response = await cases[route].run(new Request(url, { method: original.method }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ details: [expect.objectContaining({ path: [key] })] })
    expect(execute).not.toHaveBeenCalled()
  })

  it('accepts a DELETE whose body is an empty stream, as the Next.js runtime delivers it', async () => {
    const { execute } = fixture()
    const response = await DELETE(new Request(`http://localhost/api/customers/contact-points?${new URLSearchParams(cases.delete.query)}`, {
      method: 'DELETE', body: '',
    }))
    expect(response.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each(['list', 'options'] as const)('rejects unknown %s query parameters', async (route) => {
    fixture()
    expect((await cases[route].run(request(route, { query: { entityId, tenantId } }))).status).toBe(400)
  })

  it('dispatches the strictly reparsed guard payload with the parent scope', async () => {
    const { execute, runAfterSuccess } = fixture()
    const modifiedPayload = { id, isPrimary: false, value: 'edited@example.com' }
    jest.mocked(runRouteMutationGuards).mockResolvedValueOnce({ ok: true, modifiedPayload, runAfterSuccess })
    expect((await PUT(request('update'))).status).toBe(200)
    expect(execute.mock.calls[0][1].input).toEqual({ ...modifiedPayload, tenantId, organizationId })
  })

  it('uses the created record ID for callbacks even when an after-execute interceptor changes the response', async () => {
    const { execute, runAfterSuccess } = fixture()
    const original = execute.getMockImplementation()!
    execute.mockImplementationOnce(async (command, args) => {
      const completed = await original(command, args)
      return {
        ...completed, logEntry: { ...completed.logEntry, resourceId: id },
        ambient: { finalizedResult: () => ({ ...mutationResult, item: { ...item, id: randomUUID() } }) },
      }
    })
    expect((await POST(request('create'))).status).toBe(201)
    expect(runAfterSuccess).toHaveBeenCalledWith(id)
  })

  it('returns a shared 400 for an invalid guard rewrite', async () => {
    const { execute, runAfterSuccess } = fixture()
    jest.mocked(runRouteMutationGuards).mockResolvedValue({
      ok: true, modifiedPayload: { id, value: 42 }, runAfterSuccess,
    })
    expect((await PUT(request('update'))).status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['create', { entityId: randomUUID() }], ['create', { kind: 'phone' }],
    ['update', { id: randomUUID() }], ['delete', { id: randomUUID() }],
    ['reconcile', { entityId: randomUUID() }], ['reconcile', { kinds: [] }],
  ] as const)('rolls back a retargeted %s command', async (route, finalInput) => {
    const { state, sequence, runAfterSuccess } = fixture()
    state.finalInput = finalInput
    const response = await cases[route].run(request(route))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'CONTACT_POINT_TARGET_MISMATCH' })
    expect(sequence).toEqual(['rollback'])
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('dispatches only the kinds retained by the guard and refuses interceptor widening', async () => {
    const { execute, state, runAfterSuccess, sequence } = fixture()
    jest.mocked(runRouteMutationGuards).mockResolvedValue({ ok: true, modifiedPayload: { entityId, kinds: ['phone'] }, runAfterSuccess })
    expect((await reconcile(request('reconcile'))).status).toBe(200)
    expect(execute.mock.calls[0][1].input.kinds).toEqual(['phone'])
    state.finalInput = { kinds: ['phone', 'email'] }
    const response = await reconcile(request('reconcile'))
    expect(await response.json()).toMatchObject({ code: 'CONTACT_POINT_TARGET_MISMATCH' })
    expect(response.status).toBe(409)
    expect(sequence).toEqual(['write', 'commit', 'after', 'rollback'])
  })

  it.each(['updated', 'deleted'])('conflicts if the target is %s between the initial read and command', async (change) => {
    const { target, sequence, runAfterSuccess } = fixture()
    const current = new Date('2026-01-01T12:01:00.001Z')
    jest.mocked(runRouteMutationGuards).mockImplementation(async () => {
      target.updatedAt = current
      if (change === 'deleted') target.deletedAt = current
      return { ok: true, runAfterSuccess }
    })
    const response = await PUT(request('update'))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'optimistic_lock_conflict', currentUpdatedAt: current.toISOString(), expectedUpdatedAt: timestamp,
    })
    expect(sequence).toEqual(['rollback'])
  })

  it.each([
    [timestamp, undefined, 409], [undefined, undefined, 404], ['invalid', undefined, 404],
    ['1970-01-01T00:00:00.000Z', undefined, 404], [timestamp, 'customers.person', 404],
  ] as const)('handles a deleted target for token %s and resource selection %s', async (version, setting, status) => {
    const { target } = fixture()
    target.deletedAt = new Date(timestamp)
    if (setting) process.env.OM_OPTIMISTIC_LOCK = setting
    expect((await DELETE(request('delete', { version }))).status).toBe(status)
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
  })
})

describe('command errors and OpenAPI', () => {
  it.each([
    new CrudHttpError(409, { error: 'drift', code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind: 'email' }),
    new CrudHttpError(409, { error: 'duplicate', code: 'CONTACT_POINT_DUPLICATE' }),
    new CrudHttpError(422, { error: 'limit', code: 'CONTACT_POINT_LIMIT' }),
    new CrudHttpError(422, { error: 'invalid', fieldErrors: { value: 'invalid' } }),
    new CrudHttpError(500, { error: 'unreadable', code: 'CONTACT_POINT_UNREADABLE' }),
    new CrudHttpError(500, { error: 'invariant', code: 'CONTACT_POINT_PRIMARY_INVARIANT' }),
    new EncryptionUnavailableError({ retryAfterSeconds: 7 }),
    new CommandInterceptorError('custom', { status: 429, body: { reason: 'Quota reached' } }),
  ])('preserves command rejection %s and skips callbacks', async (error) => {
    const { execute, sequence } = fixture()
    execute.mockRejectedValue(error)
    const response = await POST(request('create', { body: { ...cases.create.body, value: '' } }))
    expect(response.status).toBe(error.status)
    expect(await response.json()).toEqual(error instanceof CrudHttpError ? error.body : getCommandInterceptorHttpRejection(error)?.body)
    if (error instanceof EncryptionUnavailableError) expect(response.headers.get('retry-after')).toBe('7')
    expect(sequence).toEqual(['rollback'])
  })

  const path = '/api/customers/contact-points'
  const doc = buildOpenApiDocument([{ id: 'customers', apis: [{ path, docs: openApi, metadata, handlers: { GET, POST, PUT, DELETE } }] }])

  it('publishes the strict pending stub and stored primary shapes in the list response', () => {
    const { properties } = doc.paths[path].get.responses['200'].content['application/json'].schema
    for (const kind of ['email', 'phone']) {
      const primary = properties.primaries.properties[kind]
      expect(primary.anyOf).toContainEqual({ type: 'null' })
      const union = primary.anyOf.find((variant: { oneOf?: unknown[] }) => variant.oneOf)
      const [stored, pending] = union.oneOf
      expect(stored.properties.pending.enum).toEqual([false])
      expect(stored.required).toContain('typeEntry')
      expect(stored.properties).not.toHaveProperty('deliverySource')
      expect(pending.properties.pending.enum).toEqual([true])
      expect(pending.required.sort()).toEqual(['id', 'kind', 'pending', 'value'])
    }
  })

  it.each(['POST', 'PUT', 'DELETE'] as const)('documents the %s operation header and plugin rejection responses', (method) => {
    const operation = doc.paths[path][method.toLowerCase()]
    expect(operation.responses).toMatchObject({
      [method === 'POST' ? 201 : 200]: { headers: { 'x-om-operation': { schema: { type: 'string' } } } },
      '409': { content: { 'application/json': { schema: expect.any(Object) } } },
      default: expect.any(Object),
    })
  })
})
