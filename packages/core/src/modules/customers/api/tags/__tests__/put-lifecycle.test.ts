import { asValue, createContainer, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { registerEventModuleConfigs } from '@open-mercato/shared/modules/events'
import '../../../commands/tags'
import { CustomerTag } from '../../../data/entities'
import { eventsConfig } from '../../../events'
import { PUT } from '../route'

const tenantId = 'c0ffee00-cafe-4000-8000-000000000011'
const organizationId = 'c0ffee00-cafe-4000-8000-000000000012'
const userId = 'c0ffee00-cafe-4000-8000-000000000013'
const id = 'c0ffee00-cafe-4000-8000-000000000014'
const scope = { tenantId, organizationId }
let mockContainer: AwilixContainer

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const authenticate = async () => ({ sub: userId, tenantId, orgId: organizationId })
  return { getAuthFromRequest: authenticate, getAuthFromCookies: authenticate }
})
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId],
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

beforeAll(() => registerEventModuleConfigs([eventsConfig]))
afterAll(() => registerEventModuleConfigs([]))
afterEach(async () => {
  registerMutationGuards([])
  registerApiInterceptors([])
  await mockContainer?.dispose()
})

it.each([
  { outcome: 'success', status: 200, trace: ['before', 'guard', 'persist', 'audit', 'domain-event', 'after', 'guard-success'] },
  { outcome: 'guard refusal', status: 422, trace: ['before', 'guard'] },
  { outcome: 'response rejection', status: 500, trace: ['before', 'guard', 'persist', 'audit', 'domain-event', 'after'] },
])('updates a customer tag through the registered command — $outcome', async ({ outcome, status, trace: expectedTrace }) => {
  const trace: string[] = []
  let persisted = Object.assign(new CustomerTag(), { id, ...scope, slug: 'fixture-tag', label: 'Original label' })
  let managed: CustomerTag | undefined
  const findOne = jest.fn(async (_entity: typeof CustomerTag, where: {
    id: string; tenantId?: string; organizationId?: { $in: string[] }
  }) => {
    if (where.id !== persisted.id || (where.tenantId && where.tenantId !== persisted.tenantId)) return null
    if (where.organizationId && !where.organizationId.$in.includes(persisted.organizationId)) return null
    managed = Object.assign(new CustomerTag(), persisted)
    return managed
  })
  const em = {
    fork: () => em,
    findOne,
    async flush() {
      if (!managed) throw new Error('[internal] No managed customer tag to flush')
      persisted = Object.assign(new CustomerTag(), managed)
      trace.push('persist')
    },
  }
  const container = createContainer()
  const log = jest.fn(async (input: Record<string, unknown>) => {
    trace.push('audit')
    return { ...input, id: 'tag-audit', undoToken: 'test-undo', createdAt: '2026-12-01T10:01:00Z' }
  })
  container.register({
    em: asValue(em), commandBus: asValue(new CommandBus()),
    dataEngine: asValue(new DefaultDataEngine(em as unknown as EntityManager, container)),
    actionLogService: asValue({ log }),
    eventBus: asValue({ emitEvent: async (name: string) => { if (name === 'customers.tag.updated') trace.push('domain-event') } }),
  })
  mockContainer = container

  const refused = outcome === 'guard refusal'
  const validate = jest.fn(async () => {
    trace.push('guard')
    return refused
      ? { ok: false, status: 422, message: 'Fixture guard refused' }
      : { ok: true, shouldRunAfterSuccess: true, modifiedPayload: { label: 'Guarded label' } }
  })
  registerMutationGuards([{ moduleId: 'fixture', guards: [{
    id: 'fixture.tag-update', targetEntity: 'customers.tag', operations: ['update'], validate,
    async afterSuccess() { trace.push('guard-success') },
  }] }])
  const afterResponses: Array<{ status: number; label: string }> = []
  registerApiInterceptors([{ moduleId: 'fixture', interceptors: [{
    id: 'fixture.tag-interceptor', targetRoute: 'customers/tags', methods: ['PUT'],
    async before(request) {
      trace.push('before')
      return { ok: true, body: { ...request.body, label: 'Intercepted label' } }
    },
    async after(_request, response) {
      trace.push('after')
      afterResponses.push({ status: response.statusCode, label: persisted.label })
      if (outcome === 'response rejection') throw new Error('[internal] Fixture rejected the tag response')
    },
  }] }])

  const response = await PUT(new Request('http://localhost/api/customers/tags', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, label: 'Caller label' }),
  }))
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject(
    status === 200 ? { ok: true } : { error: refused ? 'Fixture guard refused' : 'Internal interceptor error' },
  )
  expect(trace).toEqual(expectedTrace)
  expect(validate).toHaveBeenCalledWith(expect.objectContaining({
    ...scope, resourceId: id, operation: 'update', mutationPayload: { id, ...scope, label: 'Intercepted label' },
  }))
  expect(persisted).toMatchObject({ id, ...scope, label: refused ? 'Original label' : 'Guarded label' })
  expect(afterResponses).toEqual(refused ? [] : [{ status: 200, label: 'Guarded label' }])
  if (refused) expect(findOne).not.toHaveBeenCalled()
  else expect(findOne).toHaveBeenCalledWith(CustomerTag, { id, tenantId, organizationId: { $in: [organizationId] } })
  expect(log).toHaveBeenCalledTimes(refused ? 0 : 1)
  if (status === 200) {
    expect(deserializeOperationMetadata(response.headers.get('x-om-operation'))).toMatchObject({
      id: 'tag-audit', commandId: 'customers.tags.update', resourceId: id,
    })
  } else {
    expect(response.headers.get('x-om-operation')).toBeNull()
  }
})
