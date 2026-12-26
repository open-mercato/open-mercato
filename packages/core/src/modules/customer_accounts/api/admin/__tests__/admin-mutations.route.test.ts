/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import '@open-mercato/core/modules/customer_accounts/commands'
import { POST as createRole } from '../roles'
import { PUT as updateRole, DELETE as deleteRole } from '../roles/[id]'
import { POST as createUser } from '../users'
import { PUT as updateUser, DELETE as deleteUser } from '../users/[id]'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const id = '33333333-3333-4333-8333-333333333333'
const roleId = '44444444-4444-4444-8444-444444444444'
const mockAuth = { sub: 'staff', tenantId, orgId }
const mockEmit = jest.fn().mockResolvedValue(undefined)
const mockLog = jest.fn(async (_entry: unknown) => null)
const mockInvalidate = jest.fn()
const mockUserService = {
  findByEmail: jest.fn(),
  createUser: jest.fn(async (email: string, _password: string, displayName: string) => ({ id, email, displayName })),
  softDelete: jest.fn(),
}
const mockRevokeAllUserSessions = jest.fn()
const mockEm = {
  transactional: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  persist: jest.fn(),
  create: jest.fn(),
  flush: jest.fn(),
  nativeUpdate: jest.fn(),
  nativeDelete: jest.fn(),
}
const services: Record<string, unknown> = {
  commandBus: new CommandBus(),
  actionLogService: { log: mockLog },
  rbacService: { userHasAllFeatures: async () => true, getGrantedFeatures: async () => ['customer_accounts.*'] },
  customerRbacService: { invalidateUserCache: mockInvalidate },
  customerUserService: mockUserService,
  customerSessionService: { revokeAllUserSessions: mockRevokeAllUserSessions },
  em: mockEm,
}
const mockContainer = {
  hasRegistration: (name: string) => Object.prototype.hasOwnProperty.call(services, name),
  resolve: (name: string) => services[name],
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => mockAuth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async () => mockAuth.orgId,
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: mockAuth.orgId,
    filterIds: [mockAuth.orgId],
    allowedIds: [mockAuth.orgId],
    tenantId: mockAuth.tenantId,
  }),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

const password = `Aa1!${randomUUID()}`
const userInput = { email: 'account@example.test', password, displayName: 'Buyer' }
const cases = [
  ['user', 'create', createUser, 'POST', userInput],
  ['user', 'update', updateUser, 'PUT', { displayName: 'Renamed' }],
  ['user', 'delete', deleteUser, 'DELETE', undefined],
  ['role', 'create', createRole, 'POST', { name: 'Buyer', slug: 'buyer' }],
  ['role', 'update', updateRole, 'PUT', { name: 'Renamed' }],
  ['role', 'delete', deleteRole, 'DELETE', undefined],
] as const

function request(method: string, body?: unknown) {
  return new Request('http://localhost/api/customer_accounts/admin', { method, body: JSON.stringify(body) })
}

const validate = jest.fn()
const afterSuccess = jest.fn()
const beforeExecute = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  beforeExecute.mockReset()
  mockEm.findOne.mockResolvedValue({ id, displayName: 'Buyer', tenantId, organizationId: orgId })
  mockEm.transactional.mockImplementation(async (work) => work(mockEm))
  registerMutationGuards([{
    moduleId: 'test',
    guards: ['user', 'role'].map((entity) => ({
      id: 'test.' + entity, targetEntity: 'customer_accounts.' + entity,
      operations: ['create', 'update', 'delete'], validate, afterSuccess,
    })),
  }])
  registerCommandInterceptors([{
    moduleId: 'test', interceptors: [{ id: 'test.admin', targetCommand: 'customer_accounts.*', beforeExecute }],
  }])
  validate.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true })
})

afterEach(() => {
  registerMutationGuards([])
  registerCommandInterceptors([])
})

it.each(cases)('blocks %s.%s at the registry before dispatch', async (entity, operation, handler, method, data) => {
  validate.mockResolvedValue({ ok: false, status: 423, body: { error: 'locked' } })
  const response = await handler(request(method, data), { params: { id } })
  expect(response.status).toBe(423)
  await expect(response.json()).resolves.toEqual({ error: 'locked' })
  expect(validate).toHaveBeenCalledWith(expect.objectContaining({
    tenantId, organizationId: orgId, userId: mockAuth.sub,
    operation, resourceKind: 'customer_accounts.' + entity, resourceId: operation === 'create' ? null : id,
  }))
  expect(beforeExecute).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it.each(cases)('dispatches %s.%s and honors interceptor rejection', async (entity, operation, handler, method, data) => {
  beforeExecute.mockResolvedValue({ ok: false, status: 422, body: { error: 'blocked' } })
  const response = await handler(request(method, data), { params: { id } })
  expect(response.status).toBe(422)
  await expect(response.json()).resolves.toEqual({ error: 'blocked' })
  expect(beforeExecute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    commandId: `customer_accounts.${entity}.${operation}`, selectedOrganizationId: orgId,
  }))
  expect(mockLog).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it('marks a staff-created account verified so the login gate accepts it', async () => {
  const response = await createUser(request('POST', userInput))
  expect(response.status).toBe(201)
  expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ id, emailVerifiedAt: expect.any(Date) }))
})

it('uses the transformed input, records only audit metadata and passes the created id to the guard', async () => {
  validate.mockResolvedValue({ ok: true, modifiedPayload: { displayName: 'Reviewed' }, shouldRunAfterSuccess: true })
  const response = await createUser(request('POST', userInput))
  expect(response.status).toBe(201)
  await expect(response.json()).resolves.toEqual({ ok: true, user: { id, email: userInput.email, displayName: 'Reviewed' } })
  expect(mockLog).toHaveBeenCalledTimes(1)
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({
    commandId: 'customer_accounts.user.create', actorUserId: mockAuth.sub, tenantId, organizationId: orgId,
    resourceKind: 'customer_accounts.user', resourceId: id,
  }))
  expect(mockLog.mock.calls[0][0]).not.toHaveProperty('commandPayload')
  expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: id }))
})

it('rejects invalid transformations before invoking the command', async () => {
  validate.mockResolvedValue({ ok: true, modifiedPayload: { roleIds: ['invalid'] } })
  expect((await createUser(request('POST', userInput))).status).toBe(400)
  expect(beforeExecute).not.toHaveBeenCalled()
  expect(mockUserService.createUser).not.toHaveBeenCalled()
})

it('prevents an interceptor redirecting a guarded record mutation', async () => {
  beforeExecute.mockResolvedValue({ modifiedInput: { id: roleId } })
  expect((await deleteUser(request('DELETE'), { params: { id } })).status).toBe(403)
  expect(mockEm.findOne).toHaveBeenCalledTimes(1)
  expect(mockEm.findOne).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id, tenantId, deletedAt: null, organizationId: { $in: [orgId] } }),
    undefined,
  )
  expect(mockEm.findOne).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id: roleId }),
    expect.anything(),
  )
  expect(mockEm.flush).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it('surfaces a persistent deletion enqueue failure after the user deletion commits', async () => {
  const scope = { tenantId, organizationId: orgId }
  const email = 'deleted@example.test'
  const enqueueError = new Error('test enqueue failure')
  mockEm.findOne.mockResolvedValue({ id, email, ...scope })
  const deletion = Promise.withResolvers<void>()
  const deletionStarted = Promise.withResolvers<void>()
  mockUserService.softDelete.mockImplementationOnce(() => {
    deletionStarted.resolve()
    return deletion.promise
  })
  mockEmit.mockRejectedValueOnce(enqueueError)

  const response = deleteUser(request('DELETE'), { params: { id } })
  await Promise.race([deletionStarted.promise, response])
  expect(mockEmit).not.toHaveBeenCalled()
  deletion.resolve()

  await expect(response).rejects.toBe(enqueueError)
  expect(mockUserService.softDelete).toHaveBeenCalledWith(id, scope, { deletedBy: mockAuth.sub })
  expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(id)
  expect(mockEmit).toHaveBeenCalledWith(
    'customer_accounts.user.deleted',
    { id, email, ...scope, deletedBy: mockAuth.sub },
    { ...scope, persistent: true },
  )
  expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id, ...scope, deletionCleanupPendingAt: { $ne: null } }),
    expect.objectContaining({ deletionCleanupAttempts: 1, deletionCleanupNextAttemptAt: expect.any(Date) }),
  )
  expect(afterSuccess).not.toHaveBeenCalled()
})

it('resumes and clears a pending deletion cleanup when staff repeats DELETE after an enqueue failure', async () => {
  const scope = { tenantId, organizationId: orgId }
  const pendingUser = {
    id,
    email: `erased+${id}@erased.invalid`,
    ...scope,
    deletedAt: new Date('2026-12-22T10:00:00.000Z'),
    deletionCleanupPendingAt: new Date('2026-12-22T10:00:00.000Z'),
    deletionCleanupDeletedBy: mockAuth.sub,
    deletionCleanupAttempts: 1,
  }
  mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
    if (where.deletedAt === null) return null
    if (where.deletionCleanupPendingAt) return pendingUser
    return null
  })

  const response = await deleteUser(request('DELETE'), { params: { id } })

  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toEqual({ ok: true })
  expect(mockUserService.softDelete).not.toHaveBeenCalled()
  expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(id)
  expect(mockEmit).toHaveBeenCalledWith(
    'customer_accounts.user.deleted',
    { id, email: `erased+${id}@erased.invalid`, ...scope, deletedBy: mockAuth.sub },
    { ...scope, persistent: true },
  )
  expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id, ...scope, deletionCleanupPendingAt: { $ne: null } }),
    {
      deletionCleanupPendingAt: null,
      deletionCleanupDeletedBy: null,
      deletionCleanupNextAttemptAt: null,
      deletionCleanupAttempts: 0,
    },
  )
})

it('returns 404 when repeating DELETE for an already-deleted user with no pending cleanup', async () => {
  mockEm.findOne.mockResolvedValue(null)

  const response = await deleteUser(request('DELETE'), { params: { id } })

  expect(response.status).toBe(404)
  expect(mockUserService.softDelete).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalled()
})

it('keeps the profile flush inside the failed role transaction and suppresses success effects', async () => {
  const stored = { id, displayName: 'Original', tenantId, organizationId: orgId }
  const pending = { ...stored }
  mockEm.findOne.mockResolvedValueOnce(stored)
  const tx = {
    ...mockEm,
    execute: jest.fn(async () => [{ person_entity_id: null, customer_entity_id: null }]),
    findOne: jest.fn(async () => pending),
    find: jest.fn(async () => [{ id: roleId }]),
    flush: jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('role write failed')),
  }
  mockEm.transactional.mockImplementation(async (work) => {
    const result = await work(tx)
    Object.assign(stored, pending)
    return result
  })
  const update = updateUser(request('PUT', { displayName: 'Edited', roleIds: [roleId] }), { params: { id } })
  await expect(update).rejects.toThrow('role write failed')
  expect(pending.displayName).toBe('Edited')
  expect(stored.displayName).toBe('Original')
  expect(mockEm.flush).not.toHaveBeenCalled()
  expect(mockInvalidate).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it.each([
  { tenantId: roleId, selectedId: orgId, filterIds: null, allowedIds: null },
  { tenantId, selectedId: orgId, filterIds: [], allowedIds: null },
  { tenantId, selectedId: orgId, filterIds: [orgId], allowedIds: [roleId] },
])('rejects direct commands outside the authenticated organization scope', async (organizationScope) => {
  const ctx = {
    container: mockContainer, auth: mockAuth, organizationScope,
    selectedOrganizationId: orgId, organizationIds: [orgId],
  } as unknown as CommandRuntimeContext
  await expect(new CommandBus().execute('customer_accounts.user.delete', { ctx, input: { id } })).rejects.toMatchObject({ status: 403 })
  expect(mockEm.findOne).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
})
