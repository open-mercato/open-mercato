/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import type { MutationGuard, MutationGuardAfterInput, MutationGuardInput } from '@open-mercato/shared/lib/crud/mutation-guard-registry'

const mockEmit = jest.fn(async (..._args: unknown[]) => {})
const mockLog = jest.fn(async (..._args: unknown[]) => {})
const mockLegacyValidate = jest.fn(async (input: { resourceId: string }) => ({ ok: true, shouldRunAfterSuccess: true, metadata: { validatedTarget: input.resourceId } }))
const mockLegacyAfter = jest.fn(async (..._args: unknown[]) => {})
const mockContainer = createContainer()
mockContainer.register({
  eventBus: asValue({ emitEvent: mockEmit }),
  rbacService: asValue({ getGrantedFeatures: async () => ['query_index.purge'] }),
  crudMutationGuardService: asValue({ validateMutation: mockLegacyValidate, afterMutationSuccess: mockLegacyAfter }),
})
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => ({ sub: 'user', tenantId: 'tenant', orgId: 'org' }) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({ recordIndexerLog: (...args: unknown[]) => mockLog(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

import { POST } from '../api/purge'

const original = 'customers:person'
const rewritten = 'customers:company'
const callbacks: MutationGuardAfterInput[] = []
const validations: MutationGuardInput[] = []

function guard(validate: MutationGuard['validate'], priority = 50): MutationGuard {
  return {
    id: `purge.policy.${priority}`, targetEntity: 'query_index', operations: ['update'], priority,
    features: ['query_index.purge'], validate,
    async afterSuccess(input) { callbacks.push(input) },
  }
}
function register(guards: MutationGuard[]) {
  registerMutationGuards([{ moduleId: 'purge_regression', guards }])
}
function request() {
  return new Request('http://localhost/api/query_index/purge', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entityType: original }),
  })
}
function assertNoMutation() {
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(mockLegacyAfter).not.toHaveBeenCalled()
  expect(callbacks).toEqual([])
}

beforeEach(() => {
  jest.clearAllMocks()
  callbacks.length = 0
  validations.length = 0
  mockContainer.register({ crudMutationGuardService: asValue({ validateMutation: mockLegacyValidate, afterMutationSuccess: mockLegacyAfter }) })
  register([])
})
afterEach(() => register([]))

it('reauthorizes the rewritten resource and queues only that target with final-pass callback metadata', async () => {
  register([guard(async (input) => {
    validations.push(input)
    return { ok: true, modifiedPayload: { entityType: rewritten, tenantId: 'foreign', organizationId: 'foreign' }, shouldRunAfterSuccess: true, metadata: { validatedTarget: input.resourceId } }
  })])
  expect((await POST(request())).status).toBe(200)
  expect(validations.map(input => [input.resourceId, input.mutationPayload?.entityType])).toEqual([[original, original], [rewritten, rewritten]])
  expect(mockLegacyValidate.mock.calls.map(([input]) => input.resourceId)).toEqual([original, rewritten])
  expect(mockEmit).toHaveBeenCalledTimes(1)
  expect(mockEmit).toHaveBeenCalledWith('query_index.purge', { entityType: rewritten, tenantId: 'tenant', organizationId: 'org' }, expect.objectContaining({ persistent: true, tenantId: 'tenant', organizationId: 'org' }))
  expect(mockLog.mock.calls.every(([, entry]) => (entry as { entityType: string }).entityType === rewritten)).toBe(true)
  expect(callbacks).toEqual([expect.objectContaining({ resourceId: rewritten, tenantId: 'tenant', organizationId: 'org', metadata: { validatedTarget: rewritten } })])
  expect(mockLegacyAfter).toHaveBeenCalledTimes(1)
  expect(mockLegacyAfter).toHaveBeenCalledWith(expect.objectContaining({ resourceId: rewritten, metadata: { validatedTarget: rewritten } }))
})

it('lets a target-specific policy that ran before the transformer deny the final target', async () => {
  register([
    guard(async input => input.resourceId === rewritten ? { ok: false, status: 403, body: { error: 'target-denied' } } : { ok: true }, 10),
    guard(async () => ({ ok: true, modifiedPayload: { entityType: rewritten }, shouldRunAfterSuccess: true })),
  ])
  const response = await POST(request())
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: 'target-denied' })
  assertNoMutation()
})

it.each([original, 'catalog:product', '', null, 42])('rejects a second rewrite to %p without purging either target', async finalTarget => {
  register([guard(async input => ({
    ok: true, shouldRunAfterSuccess: true,
    modifiedPayload: { entityType: input.resourceId === original ? rewritten : finalTarget },
  }))])
  expect((await POST(request())).status).toBe(400)
  expect(mockLegacyValidate).toHaveBeenCalledTimes(2)
  assertNoMutation()
})

it('keeps unchanged targets on one validation pass', async () => {
  register([guard(async input => {
    validations.push(input)
    return { ok: true, shouldRunAfterSuccess: true }
  })])
  expect((await POST(request())).status).toBe(200)
  expect(validations).toHaveLength(1)
  expect(mockLegacyValidate).toHaveBeenCalledTimes(1)
  expect(mockEmit).toHaveBeenCalledWith('query_index.purge', expect.objectContaining({ entityType: original }), expect.anything())
  expect(callbacks[0].resourceId).toBe(original)
})

it('honors a legacy guard denial on the rewritten target', async () => {
  mockContainer.register({ crudMutationGuardService: asValue({
    async validateMutation(input: { resourceId: string }) {
      return input.resourceId === rewritten ? { ok: false, status: 409, body: { error: 'target-locked' } } : { ok: true, shouldRunAfterSuccess: true }
    },
    afterMutationSuccess: mockLegacyAfter,
  }) })
  register([guard(async () => ({ ok: true, modifiedPayload: { entityType: rewritten }, shouldRunAfterSuccess: true }))])
  const response = await POST(request())
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: 'target-locked' })
  assertNoMutation()
})

it('runs neither original nor final callbacks when queueing fails', async () => {
  register([guard(async () => ({ ok: true, modifiedPayload: { entityType: rewritten }, shouldRunAfterSuccess: true }))])
  mockEmit.mockRejectedValueOnce(new Error('queue-unavailable'))
  await expect(POST(request())).rejects.toThrow('queue-unavailable')
  expect(callbacks).toEqual([])
  expect(mockLegacyAfter).not.toHaveBeenCalled()
})
