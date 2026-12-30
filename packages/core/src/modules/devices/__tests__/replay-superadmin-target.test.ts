/** @jest-environment node */
import type { CommandHandler, CommandReplayAuthorizationArgs, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockCommands = new Map<string, CommandHandler>()
const mockFindDevice = jest.fn()
const mockTargetGuard = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: CommandHandler) => mockCommands.set(command.id, command),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindDevice(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanModifySuperAdminUserTarget: (...args: unknown[]) => mockTargetGuard(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => key })),
}))
jest.mock('../events', () => ({ emitDevicesEvent: jest.fn() }))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACTOR = '33333333-3333-4333-8333-333333333333'
const OWNER = '44444444-4444-4444-8444-444444444444'
const PREVIOUS_OWNER = '55555555-5555-4555-8555-555555555555'
const DEVICE = '66666666-6666-4666-8666-666666666666'
const OTHER_ORG = '77777777-7777-4777-8777-777777777777'
const OTHER_TENANT = '88888888-8888-4888-8888-888888888888'
const commandKinds = ['register', 'update', 'deactivate'] as const
const operations = ['undo', 'redo'] as const
const em = { marker: 'request-em' }
const rbacService = { marker: 'rbac' }

function context(): CommandRuntimeContext {
  return {
    container: { resolve: (name: string) => (name === 'em' ? em : rbacService) },
    auth: { sub: ACTOR, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: { tenantId: TENANT, selectedId: ORG, filterIds: [ORG], allowedIds: [ORG] },
  } as unknown as CommandRuntimeContext
}

function args(operation: 'undo' | 'redo'): CommandReplayAuthorizationArgs<unknown> {
  return {
    operation,
    input: { id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: PREVIOUS_OWNER },
    ctx: context(),
    logEntry: { resourceId: DEVICE, tenantId: TENANT, organizationId: ORG },
  }
}

function command(kind: typeof commandKinds[number]): CommandHandler {
  const handler = mockCommands.get(`devices.user_devices.${kind}`)
  if (!handler) throw new Error('[internal] Device command was not registered')
  return handler
}

async function authorize(kind: typeof commandKinds[number], params: CommandReplayAuthorizationArgs<unknown>) {
  if (kind === 'register') {
    params.input = { tenantId: TENANT, organizationId: ORG, userId: PREVIOUS_OWNER, deviceId: 'replay-device', platform: 'ios' }
  }
  await command(kind).authorizeReplay!(params)
}

beforeAll(async () => {
  await import('../commands/index')
})

beforeEach(() => {
  jest.clearAllMocks()
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: OWNER })
  mockTargetGuard.mockResolvedValue(undefined)
})

for (const kind of commandKinds) {
  for (const operation of operations) {
    test(`${kind} ${operation} rejects a currently protected owner before replay runs`, async () => {
      mockTargetGuard.mockRejectedValue(new CrudHttpError(403, { error: 'protected owner' }))

      await expect(authorize(kind, args(operation))).rejects.toMatchObject({ status: 403 })
      expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({ targetUserId: OWNER, actorUserId: ACTOR }))
    })

    test(`${kind} ${operation} uses the current owner rather than the stored input owner`, async () => {
      await expect(authorize(kind, args(operation))).resolves.toBeUndefined()
      expect(mockFindDevice).toHaveBeenCalledWith(
        em,
        expect.anything(),
        { id: DEVICE, tenantId: TENANT },
        { disableIdentityMap: true },
        { tenantId: TENANT, organizationId: null },
      )
      expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({ targetUserId: OWNER }))
    })
  }
}

test.each(commandKinds)('%s undo guards the snapshot target rather than inconsistent log metadata', async (kind) => {
  const params = args('undo')
  params.logEntry.resourceId = PREVIOUS_OWNER
  params.logEntry.snapshotBefore = { id: DEVICE }
  params.logEntry.snapshotAfter = { id: DEVICE }

  await authorize(kind, params)
  expect(mockFindDevice.mock.calls[0][2]).toEqual({ id: DEVICE, tenantId: TENANT })
  expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({ targetUserId: OWNER }))
})

test('register redo checks its destination owner even when the previous row no longer exists', async () => {
  mockFindDevice.mockResolvedValue(null)
  mockTargetGuard.mockRejectedValue(new CrudHttpError(403, { error: 'protected owner' }))

  await expect(authorize('register', args('redo'))).rejects.toMatchObject({ status: 403 })
  expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({ targetUserId: PREVIOUS_OWNER }))
})

test('own-device replay keeps its exemption', async () => {
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: ACTOR })

  await expect(authorize('update', args('undo'))).resolves.toBeUndefined()
  expect(mockTargetGuard).not.toHaveBeenCalled()
})

test('replay rejects a device outside the active organization', async () => {
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: OTHER_ORG, userId: OWNER })

  await expect(authorize('update', args('undo'))).rejects.toMatchObject({ status: 403 })
  expect(mockTargetGuard).not.toHaveBeenCalled()
})

test('replay rejects a foreign-tenant source log before any device lookup', async () => {
  const params = args('undo')
  params.logEntry.tenantId = OTHER_TENANT

  await expect(authorize('update', params)).rejects.toMatchObject({ status: 404 })
  expect(mockFindDevice).not.toHaveBeenCalled()
})

test('replay reuses a supplied transactional entity manager', async () => {
  const params = args('undo')
  const transactionalEm = { marker: 'transaction-em' }
  params.ctx.transactionalEm = transactionalEm as unknown as NonNullable<CommandRuntimeContext['transactionalEm']>

  await authorize('update', params)
  expect(mockFindDevice.mock.calls[0][0]).toBe(transactionalEm)
  expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({ em: transactionalEm }))
})

test('API keys cannot replay user-owned device mutations', async () => {
  const params = args('undo')
  params.ctx.auth = { sub: 'api_key:test', isApiKey: true, tenantId: TENANT, orgId: ORG }

  await expect(authorize('update', params)).rejects.toMatchObject({ status: 403 })
  expect(mockFindDevice).not.toHaveBeenCalled()
})

test('replay uses verified device organizationId instead of raw auth.orgId when selectedOrganizationId is null', async () => {
  const params = args('undo')
  params.ctx.selectedOrganizationId = null
  params.ctx.organizationScope = { tenantId: TENANT, selectedId: null, filterIds: null, allowedIds: null }
  params.ctx.auth = { sub: ACTOR, tenantId: TENANT, orgId: OTHER_ORG }
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: OWNER })

  await expect(authorize('update', params)).resolves.toBeUndefined()
  expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({
    targetUserId: OWNER,
    organizationId: ORG,
  }))
})
