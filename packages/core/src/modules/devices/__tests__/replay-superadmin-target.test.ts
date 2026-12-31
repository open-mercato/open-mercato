/** @jest-environment node */
import type { CommandHandler, CommandReplayAuthorizationArgs, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockCommands = new Map<string, CommandHandler>()
const mockFindDevice = jest.fn()
const mockTargetGuard = jest.fn()
const mockHasFeatures = jest.fn()
const mockResolveFeatureOrgAccess = jest.fn()
const mockEmitUndoSideEffects = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: CommandHandler) => mockCommands.set(command.id, command),
}))
jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => unknown | Promise<unknown>>) => {
    for (const phase of phases) await phase()
  },
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: (...args: unknown[]) => mockEmitUndoSideEffects(...args),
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
const em = {
  marker: 'request-em',
  findOne: jest.fn(),
  fork: jest.fn(),
}
em.fork.mockReturnValue(em)
const dataEngine = { marker: 'data-engine' }
const rbacService = {
  marker: 'rbac',
  userHasAllFeaturesWithEntityManager: (...args: unknown[]) => mockHasFeatures(...args),
  resolveFeatureOrganizationAccessWithEntityManager: (...args: unknown[]) => mockResolveFeatureOrgAccess(...args),
}

function context(): CommandRuntimeContext {
  return {
    container: {
      hasRegistration: (name: string) => name === 'em' || name === 'rbacService' || name === 'dataEngine',
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return dataEngine
        return rbacService
      },
    },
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
  mockHasFeatures.mockResolvedValue(true)
  mockResolveFeatureOrgAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
  mockEmitUndoSideEffects.mockResolvedValue(undefined)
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

test('replay on a null-org device checks superadmin target at null scope rather than selectedOrganizationId or auth.orgId', async () => {
  const params = args('undo')
  params.ctx.selectedOrganizationId = ORG
  params.ctx.organizationScope = { tenantId: TENANT, selectedId: ORG, filterIds: [ORG], allowedIds: null }
  params.ctx.auth = { sub: ACTOR, tenantId: TENANT, orgId: OTHER_ORG }
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER })

  await expect(authorize('update', params)).resolves.toBeUndefined()
  expect(mockTargetGuard).toHaveBeenCalledWith(expect.objectContaining({
    targetUserId: OWNER,
    organizationId: null,
  }))
})

test.each(commandKinds)('%s declares replayAuthorization with devices.manage / devices.admin and resolveScope', (kind) => {
  const handler = command(kind)
  expect(handler.replayAuthorization).toMatchObject({
    features: [['devices.manage'], ['devices.admin']],
  })
  expect(typeof (handler.replayAuthorization as { resolveScope?: unknown }).resolveScope).toBe('function')
})

test.each(commandKinds)('%s allows devices.manage-only caller to replay own device and denies non-self target', async (kind) => {
  mockHasFeatures.mockImplementation(
    async (_em: unknown, _uid: string, features: string[]) => features.includes('devices.manage'),
  )

  // Own device -> allowed on undo and declarative check
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: ACTOR })
  const ownParams = args('undo')
  ownParams.logEntry.commandPayload = {
    undo: {
      before: { id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: ACTOR },
      after: { id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: ACTOR },
    },
  }
  await expect(authorize(kind, ownParams)).resolves.toBeUndefined()
  const ownEval = await evaluateCommandReplayAuthorization({
    handler: command(kind),
    operation: 'undo',
    logEntry: ownParams.logEntry,
    ctx: ownParams.ctx,
    em,
    rbacService,
  })
  expect(ownEval.allowed).toBe(true)

  // Non-self device -> requires devices.admin -> 403 in authorizeReplay
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: OWNER })
  const otherParams = args('undo')
  otherParams.logEntry.commandPayload = {
    undo: {
      before: { id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: OWNER },
      after: { id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: OWNER },
    },
  }
  await expect(authorize(kind, otherParams)).rejects.toMatchObject({ status: 403 })
})

test('snapshot fallback enforces devices.admin when live UserDevice row is missing and fails closed when unresolved', async () => {
  mockFindDevice.mockResolvedValue(null)
  mockHasFeatures.mockImplementation(
    async (_em: unknown, _uid: string, features: string[]) => features.includes('devices.manage'),
  )
  mockResolveFeatureOrgAccess.mockImplementation(
    async (_em: unknown, _uid: string, features: string[]) => ({
      unrestricted: features.includes('devices.manage') && !features.includes('devices.admin'),
      filterOrganizationIds: () => [],
    }),
  )

  // Snapshot carries another user's userId -> denied without devices.admin
  const snapshotParams = args('undo')
  snapshotParams.logEntry.commandPayload = {
    undo: {
      before: { id: DEVICE, tenantId: TENANT, organizationId: ORG, userId: OWNER },
    },
  }
  await expect(authorize('update', snapshotParams)).rejects.toMatchObject({ status: 403 })

  // Completely unresolved target (no live row, no snapshot userId) -> fail closed without devices.admin
  const unresolvedParams = args('undo')
  await expect(authorize('update', unresolvedParams)).rejects.toMatchObject({ status: 403 })
})

test.each(commandKinds)('%s undo scopes UserDevice lookup by tenantId and rejects cross-tenant snapshot', async (kind) => {
  const snapshot = {
    id: DEVICE,
    tenantId: TENANT,
    organizationId: ORG,
    userId: ACTOR,
    deviceId: 'dev-1',
    platform: 'ios',
    clientAppVersion: null,
    osVersion: null,
    locale: null,
    pushTokenFingerprint: null,
    pushProvider: null,
    pushTokenUpdatedAt: null,
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  }
  const liveRow = {
    ...snapshot,
    lastSeenAt: new Date(snapshot.lastSeenAt),
    deletedAt: null,
  }
  mockFindDevice.mockResolvedValue(liveRow)

  const ctx = context()
  const logEntry = {
    id: `log-${kind}`,
    resourceId: DEVICE,
    tenantId: TENANT,
    organizationId: ORG,
    commandPayload: {
      undo: kind === 'register' ? { after: snapshot } : { before: snapshot },
    },
  }

  await command(kind).undo!({ input: {}, ctx, logEntry })
  expect(mockFindDevice).toHaveBeenCalledWith(em, expect.anything(), { id: DEVICE, tenantId: TENANT })

  mockFindDevice.mockClear()
  const foreignSnapshot = { ...snapshot, tenantId: OTHER_TENANT }
  const foreignLog = {
    ...logEntry,
    tenantId: OTHER_TENANT,
    commandPayload: {
      undo: kind === 'register' ? { after: foreignSnapshot } : { before: foreignSnapshot },
    },
  }
  await expect(command(kind).undo!({ input: {}, ctx, logEntry: foreignLog })).rejects.toMatchObject({ status: 404 })
  expect(mockFindDevice).not.toHaveBeenCalled()
})

test.each(commandKinds)('%s requires unrestricted devices.admin for another user null-org device', async (kind) => {
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER })
  // The feature check passes, but the caller has no unrestricted tenant-wide access
  mockHasFeatures.mockResolvedValue(true)
  mockResolveFeatureOrgAccess.mockImplementation(
    async (_em: unknown, _uid: string, features: string[]) => ({
      unrestricted: features.includes('devices.manage') && !features.includes('devices.admin'),
      filterOrganizationIds: () => [ORG],
    }),
  )

  const ctx = context()
  ctx.organizationScope = { tenantId: TENANT, selectedId: ORG, filterIds: [ORG], allowedIds: null }
  const redoInput = kind === 'register'
    ? { tenantId: TENANT, organizationId: null, userId: OWNER, deviceId: 'replay-device', platform: 'ios' }
    : { id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER }
  const logEntry = {
    resourceId: DEVICE,
    tenantId: TENANT,
    organizationId: null,
    commandPayload: {
      undo: {
        before: { id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER },
        after: { id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER },
      },
      __redoInput: redoInput,
    },
  }

  for (const operation of operations) {
    const params: CommandReplayAuthorizationArgs<unknown> = { operation, input: redoInput, ctx, logEntry }
    await expect(command(kind).authorizeReplay!(params)).rejects.toMatchObject({ status: 403 })
    const evaluated = await evaluateCommandReplayAuthorization({
      handler: command(kind),
      operation,
      logEntry,
      ctx,
      em,
      rbacService,
    })
    expect(evaluated.allowed).toBe(true)
    expect(evaluated.resolvedScope).toMatchObject({ organizationId: null, isTenantWide: true })
  }
  expect(mockResolveFeatureOrgAccess).toHaveBeenCalledWith(em, ACTOR, ['devices.admin'], { tenantId: TENANT })

  // Unrestricted devices.admin succeeds on the same null-org device for both undo and redo
  mockResolveFeatureOrgAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
  for (const operation of operations) {
    const params: CommandReplayAuthorizationArgs<unknown> = { operation, input: redoInput, ctx, logEntry }
    await expect(command(kind).authorizeReplay!(params)).resolves.toBeUndefined()
    const adminEval = await evaluateCommandReplayAuthorization({
      handler: command(kind),
      operation,
      logEntry,
      ctx,
      em,
      rbacService,
    })
    expect(adminEval.allowed).toBe(true)
  }
})

test.each(commandKinds)('%s blocks org-restricted devices.admin on null-org device regardless of logEntry.organizationId', async (kind) => {
  // The scope comes from the device (organizationId: null), not from the log entry
  mockFindDevice.mockResolvedValue({ id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER })
  mockHasFeatures.mockResolvedValue(true)
  mockResolveFeatureOrgAccess.mockResolvedValue({ unrestricted: false, filterOrganizationIds: () => [ORG] })

  const ctx = context()
  const redoInput = kind === 'register'
    ? { tenantId: TENANT, organizationId: null, userId: OWNER, deviceId: 'replay-device', platform: 'ios' }
    : { id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER }
  const logEntry = {
    resourceId: DEVICE,
    tenantId: TENANT,
    organizationId: ORG,
    commandPayload: {
      undo: {
        before: { id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER },
        after: { id: DEVICE, tenantId: TENANT, organizationId: null, userId: OWNER },
      },
      __redoInput: redoInput,
    },
  }

  for (const operation of operations) {
    const params: CommandReplayAuthorizationArgs<unknown> = { operation, input: redoInput, ctx, logEntry }
    // Central declarative check resolves organizationId: null (isTenantWide: true) and denies org-restricted caller
    const enforced = await evaluateCommandReplayAuthorization({
      handler: command(kind),
      operation,
      logEntry,
      ctx,
      em,
      rbacService,
    })
    expect(enforced.allowed).toBe(false)
    expect(enforced.resolvedScope).toMatchObject({ organizationId: null, isTenantWide: true })

    // authorizeReplay also denies
    await expect(command(kind).authorizeReplay!(params)).rejects.toMatchObject({ status: 403 })
  }

  // Same protection holds when live row is absent and only snapshots / redoInput carry organizationId: null
  mockFindDevice.mockResolvedValue(null)
  for (const operation of operations) {
    const params: CommandReplayAuthorizationArgs<unknown> = { operation, input: redoInput, ctx, logEntry }
    const snapshotOnlyEnforced = await evaluateCommandReplayAuthorization({
      handler: command(kind),
      operation,
      logEntry,
      ctx,
      em,
      rbacService,
    })
    expect(snapshotOnlyEnforced.allowed).toBe(false)
    expect(snapshotOnlyEnforced.resolvedScope).toMatchObject({ organizationId: null, isTenantWide: true })
    await expect(command(kind).authorizeReplay!(params)).rejects.toMatchObject({ status: 403 })
  }
})
