import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { LockMode } from '@mikro-orm/postgresql'
import { emitSecurityEvent } from '../../events'
import { SudoChallengeService } from '../../services/SudoChallengeService'
import { captureSudoConfigSnapshot } from '../sudoConfig.shared'

jest.mock('../../events', () => ({ emitSecurityEvent: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: EntityManager, ...[entity, where, options]: Parameters<EntityManager['findOne']>) => em.findOne(entity, where, options),
  findWithDecryption: (em: EntityManager, ...[entity, where, options]: Parameters<EntityManager['find']>) => em.find(entity, where, options),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { ChallengeMethod, SudoChallengeConfig } from '../../data/entities'
import '../createSudoConfig'
import '../updateSudoConfig'
import '../deleteSudoConfig'

type ConfigRecord = SudoChallengeConfig & {
  id: string
}

function buildRecord(overrides?: Partial<ConfigRecord>): ConfigRecord {
  return {
    id: 'config-1',
    tenantId: null,
    organizationId: null,
    label: null,
    targetIdentifier: 'security.sudo.manage',
    isEnabled: true,
    isDeveloperDefault: false,
    ttlSeconds: 300,
    challengeMethod: ChallengeMethod.AUTO,
    configuredBy: 'user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  } as ConfigRecord
}

function createContext(
  records: ConfigRecord[],
  organizations: Array<{ id: string; tenant: string; deletedAt: Date | null }> = [],
) {
  const em = {
    findOne: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity === Organization) {
        return organizations.find((organization) => {
          if (query.id !== undefined && organization.id !== query.id) return false
          if (query.tenant !== undefined) {
            if (typeof query.tenant === 'string') {
              if (organization.tenant !== query.tenant) return false
            } else if (typeof query.tenant === 'object' && query.tenant !== null) {
              const tenantQuery = query.tenant as { id?: string; deletedAt?: Date | null }
              if (tenantQuery.id !== undefined && organization.tenant !== tenantQuery.id) return false
              if ('deletedAt' in tenantQuery && tenantQuery.deletedAt !== null) return false
            }
          }
          if ('deletedAt' in query && organization.deletedAt !== query.deletedAt) return false
          return true
        }) ?? null
      }
      return records.find((record) => {
        if (query.id !== undefined && record.id !== query.id) return false
        if (query.targetIdentifier !== undefined && record.targetIdentifier !== query.targetIdentifier) return false
        if (query.tenantId !== undefined && record.tenantId !== query.tenantId) return false
        if (query.organizationId !== undefined && record.organizationId !== query.organizationId) return false
        if (query.isDeveloperDefault !== undefined && record.isDeveloperDefault !== query.isDeveloperDefault) return false
        if (query.deletedAt !== undefined && record.deletedAt !== query.deletedAt) return false
        return true
      }) ?? null
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: `created-${records.length + 1}`,
      ...data,
    })),
    persist: jest.fn((record: ConfigRecord) => records.push(record)),
    flush: jest.fn().mockResolvedValue(undefined),
  }

  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em as unknown as EntityManager
        throw new Error(`Unexpected dependency: ${name}`)
      },
    },
    em,
  }
}

describe('sudo config commands undo', () => {
  test('create undo soft-deletes the created sudo config', async () => {
    const handler = commandRegistry.get('security.sudo.config.create')
    expect(handler?.undo).toBeTruthy()

    const record = buildRecord()
    const { container } = createContext([record])

    await handler!.undo?.({
      input: undefined,
      logEntry: {
        commandPayload: {
          undo: {
            after: { id: record.id },
          },
        },
      },
      ctx: { container } as never,
    })

    expect(record.deletedAt).toBeInstanceOf(Date)
  })

  test('update undo restores the previous sudo config snapshot', async () => {
    const handler = commandRegistry.get('security.sudo.config.update')
    expect(handler?.undo).toBeTruthy()

    const record = buildRecord({
      targetIdentifier: 'changed.target',
      ttlSeconds: 900,
      challengeMethod: ChallengeMethod.PASSWORD,
    })
    const { container } = createContext([record])

    await handler!.undo?.({
      input: undefined,
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: record.id,
              tenantId: null,
              organizationId: null,
              label: null,
              targetIdentifier: 'security.sudo.manage',
              isEnabled: true,
              isDeveloperDefault: false,
              ttlSeconds: 300,
              challengeMethod: ChallengeMethod.AUTO,
              configuredBy: 'user-1',
              deletedAt: null,
            },
          },
        },
      },
      ctx: { container } as never,
    })

    expect(record.targetIdentifier).toBe('security.sudo.manage')
    expect(record.ttlSeconds).toBe(300)
    expect(record.challengeMethod).toBe(ChallengeMethod.AUTO)
  })

  test('delete undo recreates or undeletes the sudo config', async () => {
    const handler = commandRegistry.get('security.sudo.config.delete')
    expect(handler?.undo).toBeTruthy()

    const record = buildRecord({ deletedAt: new Date() })
    const { container } = createContext([record])

    await handler!.undo?.({
      input: undefined,
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: record.id,
              tenantId: null,
              organizationId: null,
              label: null,
              targetIdentifier: 'security.sudo.manage',
              isEnabled: true,
              isDeveloperDefault: false,
              ttlSeconds: 300,
              challengeMethod: ChallengeMethod.AUTO,
              configuredBy: 'user-1',
              deletedAt: null,
            },
          },
        },
      },
      ctx: { container } as never,
    })

    expect(record.deletedAt).toBeNull()
  })
})

describe('sudo config commands through the command bus', () => {
  const configId = '11111111-1111-4111-8111-111111111111'
  const tenantId = '22222222-2222-4222-8222-222222222222'
  const commands = [
    {
      commandId: 'security.sudo.config.create',
      serviceMethod: 'createConfig',
      input: { targetIdentifier: 'security.admin.mfa.reset', isEnabled: false },
    },
    {
      commandId: 'security.sudo.config.update',
      serviceMethod: 'writeConfig',
      input: { id: configId, data: { isEnabled: false } },
    },
    {
      commandId: 'security.sudo.config.delete',
      serviceMethod: 'writeConfig',
      input: { id: configId },
    },
  ] as const

  function buildBusContext(commandId: string, input: unknown) {
    const record = buildRecord({ id: configId, tenantId, targetIdentifier: 'security.admin.mfa.reset' })
    const organizations = [
      { id: '33333333-3333-4333-8333-333333333333', tenant: tenantId, deletedAt: null },
      { id: '44444444-4444-4444-8444-444444444444', tenant: tenantId, deletedAt: null },
      { id: '55555555-5555-4555-8555-555555555555', tenant: '99999999-9999-4999-8999-999999999999', deletedAt: null },
    ]
    const em = {
      ...createContext([record], organizations).em,
      find: jest.fn(async () => [] as Array<{ id: string; ancestorIds?: string[] }>),
    }
    const tx = { ...em, findOne: jest.fn(em.findOne), flush: jest.fn().mockResolvedValue(undefined) }
    const entityManager = {
      ...em,
      fork: () => entityManager,
      transactional: jest.fn(async (callback: (manager: EntityManager) => Promise<unknown>) => callback(tx as unknown as EntityManager)),
    }
    const historicalLog = {
      id: 'historical-log',
      commandId,
      actorUserId: 'user-1',
      tenantId,
      organizationId: null,
      undoToken: 'historical-undo-token',
      executionState: 'done',
      commandPayload: {
        __redoInput: input,
        undo: {
          before: { ...captureSudoConfigSnapshot(record), isEnabled: false },
          after: captureSudoConfigSnapshot(record),
        },
      },
    }
    const logs = {
      log: jest.fn(async (payload: Record<string, unknown>) => ({ id: 'new-log', ...payload })),
      findByUndoToken: jest.fn(async () => historicalLog),
      claimForUndo: jest.fn(async () => true),
      markUndone: jest.fn(),
      claimForRedo: jest.fn(async () => true),
    }
    const service = new SudoChallengeService(entityManager as unknown as EntityManager, {} as never, {} as never, {} as never)
    jest.spyOn(service, 'createConfig').mockResolvedValue(record)
    jest.spyOn(service, 'writeConfig')
    const rbacService = {
      loadAcl: jest.fn(async (): Promise<{ isSuperAdmin: boolean; organizations: string[] | null }> => ({
        isSuperAdmin: false,
        organizations: null,
      })),
      resolveFeatureOrganizationAccess: jest.fn(async (): Promise<{
        unrestricted: boolean
        filterOrganizationIds: (organizations: readonly { id: string; ancestorIds?: readonly string[] | null }[]) => string[]
      }> => ({
        unrestricted: true,
        filterOrganizationIds: (organizations) => organizations.map((organization) => organization.id),
      })),
    }
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(entityManager),
      actionLogService: asValue(logs),
      sudoChallengeService: asValue(service),
      rbacService: asValue(rbacService),
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: 'user-1', tenantId, orgId: null },
      request: new Request('http://localhost/api/audit_logs/audit-logs/actions/redo'),
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
    return { ctx, em, tx, entityManager, record, logs, service, historicalLog, rbacService }
  }

  test.each(commands)('$commandId still executes and audits without minting an undo token', async ({ commandId, serviceMethod, input }) => {
    const { ctx, logs, service } = buildBusContext(commandId, input)

    const outcome = await new CommandBus().execute(commandId, { input, ctx, skipCacheInvalidation: true })

    expect(service[serviceMethod]).toHaveBeenCalledTimes(1)
    expect(logs.log).toHaveBeenCalledTimes(1)
    expect(logs.log.mock.calls[0][0]).toMatchObject({ commandId, resourceKind: 'security.sudo_config', resourceId: configId })
    expect(logs.log.mock.calls[0][0].undoToken).toBeUndefined()
    expect(outcome.undoToken ?? null).toBeNull()
  })

  const writeCommands = commands.filter(({ serviceMethod }) => serviceMethod === 'writeConfig')

  test.each(writeCommands)('$commandId rejects stale state before a write, event or audit', async ({ commandId, input }) => {
    const { ctx, record, logs, tx, service } = buildBusContext(commandId, input)
    const registerDefault = jest.spyOn(service, 'registerDeveloperDefault')
    const before = captureSudoConfigSnapshot(record)
    const expectedUpdatedAt = new Date(record.updatedAt.getTime() - 1000).toISOString()
    jest.mocked(emitSecurityEvent).mockClear()

    await expect(new CommandBus().execute(commandId, {
      input: { ...input, expectedUpdatedAt }, ctx, skipCacheInvalidation: true,
    })).rejects.toMatchObject({
      status: 409,
      body: { error: 'record_modified', code: 'optimistic_lock_conflict', expectedUpdatedAt, currentUpdatedAt: record.updatedAt.toISOString() },
    })
    expect(tx.findOne).toHaveBeenCalledWith(SudoChallengeConfig, expect.objectContaining({ id: configId, tenantId }), {
      lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    })
    expect(tx.flush).not.toHaveBeenCalled()
    expect(emitSecurityEvent).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
    expect(captureSudoConfigSnapshot(record)).toEqual(before)
    expect(registerDefault).not.toHaveBeenCalled()
  })

  test.each([
    [undefined, true],
    ['all', true],
    ['on', false],
    ['off', false],
    ['catalog.product', false],
    ['security.sudo_config', true],
  ])('applies the shared optimistic-lock mode %s', async (mode, conflicts) => {
    const previousMode = process.env.OM_OPTIMISTIC_LOCK
    if (mode === undefined) delete process.env.OM_OPTIMISTIC_LOCK
    else process.env.OM_OPTIMISTIC_LOCK = mode
    try {
      const command = commands[1]
      const { ctx, record, tx } = buildBusContext(command.commandId, command.input)
      const expectedUpdatedAt = new Date(record.updatedAt.getTime() - 1000).toISOString()
      const write = new CommandBus().execute(command.commandId, {
        input: { ...command.input, expectedUpdatedAt }, ctx, skipCacheInvalidation: true,
      })
      if (conflicts) {
        await expect(write).rejects.toMatchObject({ status: 409 })
        expect(tx.flush).not.toHaveBeenCalled()
      } else {
        await expect(write).resolves.toMatchObject({ result: { ok: true } })
        expect(tx.flush).toHaveBeenCalledTimes(1)
      }
    } finally {
      if (previousMode === undefined) delete process.env.OM_OPTIMISTIC_LOCK
      else process.env.OM_OPTIMISTIC_LOCK = previousMode
    }
  })

  test.each(writeCommands)('$commandId reports a disappearance only after initial authorization', async ({ commandId, input }) => {
    const { ctx, record, em, tx } = buildBusContext(commandId, input)
    const expectedUpdatedAt = record.updatedAt.toISOString()
    tx.findOne.mockResolvedValueOnce(null)
    await expect(new CommandBus().execute(commandId, {
      input: { ...input, expectedUpdatedAt }, ctx, skipCacheInvalidation: true,
    })).rejects.toMatchObject({ status: 409, body: { expectedUpdatedAt, currentUpdatedAt: expectedUpdatedAt } })
    const lockedReads = tx.findOne.mock.calls.length
    em.findOne.mockResolvedValueOnce(null)
    await expect(new CommandBus().execute(commandId, {
      input: { ...input, expectedUpdatedAt }, ctx, skipCacheInvalidation: true,
    })).rejects.toMatchObject({ status: 404 })
    expect(tx.findOne).toHaveBeenCalledTimes(lockedReads)
    expect(tx.flush).not.toHaveBeenCalled()
  })

  test.each(writeCommands)('$commandId emits no event or audit on transaction failure', async ({ commandId, input }) => {
    const { ctx, logs, tx, entityManager } = buildBusContext(commandId, input)
    jest.mocked(emitSecurityEvent).mockClear()
    entityManager.transactional.mockImplementationOnce(async (callback) => {
      await callback(tx as unknown as EntityManager)
      throw new Error('[internal] commit failed')
    })
    await expect(new CommandBus().execute(commandId, { input, ctx, skipCacheInvalidation: true })).rejects.toThrow('commit failed')
    expect(tx.flush).toHaveBeenCalledTimes(1)
    expect(emitSecurityEvent).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
  })

  test.each(writeCommands)('$commandId returns only public fields after committing and audits the locked predecessor', async ({ commandId, input }) => {
    const { ctx, record, logs, entityManager, tx } = buildBusContext(commandId, input)
    const expectedUpdatedAt = record.updatedAt.toISOString()
    const predecessor = { ...captureSudoConfigSnapshot(record), label: 'current predecessor' }
    const order: string[] = []
    const enforce = jest.fn(async () => {
      expect(tx.findOne).toHaveBeenCalledTimes(1)
      expect(tx.flush).not.toHaveBeenCalled()
      order.push('guard')
    })
    ctx.container.register({ commandOptimisticLockGuardService: asValue({ enforce }) })
    entityManager.transactional.mockImplementationOnce(async (callback) => {
      record.label = predecessor.label
      const result = await callback(tx as unknown as EntityManager)
      order.push('commit')
      return result
    })
    jest.mocked(emitSecurityEvent).mockImplementationOnce(async () => { order.push('event') })
    const actual = await new CommandBus().execute(commandId, {
      input: { ...input, expectedUpdatedAt }, ctx, skipCacheInvalidation: true,
    })
    const expected = commandId.endsWith('.update') ? { ok: true, updatedAt: record.updatedAt.toISOString() } : { ok: true }
    expect({ ...actual.result as object }).toEqual(expected)
    expect(JSON.parse(JSON.stringify(actual.result))).toEqual(expected)
    expect(Object.keys(actual.result as object)).toEqual(Object.keys(expected))
    expect(enforce).toHaveBeenCalledTimes(1)
    expect(enforce).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'security.sudo_config', resourceId: configId, current: new Date(expectedUpdatedAt), expected: expectedUpdatedAt,
    }))
    expect(order).toEqual(['guard', 'commit', 'event'])
    expect(logs.log.mock.calls[0][0]).toMatchObject({ commandPayload: { undo: { before: predecessor } } })
    expect(tx.flush).toHaveBeenCalledTimes(1)
  })

  test.each(commands)('$commandId passes the actor organization restriction to the service even when combined ACL is unrestricted', async ({ commandId, serviceMethod, input }) => {
    const { ctx, em, record, service, rbacService } = buildBusContext(commandId, input)
    const orgId = '33333333-3333-4333-8333-333333333333'
    const otherOrgId = '44444444-4444-4444-8444-444444444444'
    record.organizationId = orgId
    ctx.auth = { sub: 'user-1', tenantId, orgId }
    em.find.mockResolvedValue([
      { id: orgId, ancestorIds: [] },
      { id: otherOrgId, ancestorIds: [] },
    ])
    // Combined ACL reports organizations: null because of an unrestricted companion role (e.g. employee).
    rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: null })
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (organizations) => organizations
        .filter((organization) => organization.id === orgId)
        .map((organization) => organization.id),
    })

    await new CommandBus().execute(commandId, { input, ctx, skipCacheInvalidation: true })

    expect(rbacService.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      'user-1',
      ['security.sudo.manage'],
      { tenantId },
    )
    const calls = service[serviceMethod].mock.calls as unknown[][]
    const scope = serviceMethod === 'writeConfig' ? calls[0][1] : calls[0][calls[0].length - 1]
    expect(scope).toEqual({
      tenantId,
      organizationId: null,
      isSuperAdmin: false,
      allowedOrganizationIds: [orgId],
    })
  })

  test.each(commands.slice(1))('$commandId restricts its pre-write snapshot to the authenticated scope', async ({ commandId, serviceMethod, input }) => {
    const { ctx, em, logs, service, rbacService } = buildBusContext(commandId, input)
    const orgId = '33333333-3333-4333-8333-333333333333'
    ctx.auth = { sub: 'user-1', tenantId, orgId }
    em.find.mockResolvedValue([{ id: orgId, ancestorIds: [] }])
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (organizations) => organizations
        .filter((organization) => organization.id === orgId)
        .map((organization) => organization.id),
    })
    em.findOne.mockResolvedValueOnce(null)

    await expect(new CommandBus().execute(commandId, { input, ctx, skipCacheInvalidation: true }))
      .rejects.toMatchObject({ status: 404, body: { error: 'Sudo configuration not found' } })

    expect(em.findOne).toHaveBeenCalledWith(SudoChallengeConfig, {
      id: configId,
      deletedAt: null,
      tenantId,
      isDeveloperDefault: false,
      $or: [{ organizationId: null }, { organizationId: { $in: [orgId] } }],
    }, { refresh: true })
    expect(service[serviceMethod]).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
  })

  test.each(writeCommands)('$commandId rejects missing ctx.auth.sub with 401 before touching persistence', async ({ commandId, input }) => {
    const { ctx, em, logs, service } = buildBusContext(commandId, input)
    ctx.auth = { sub: '', tenantId, orgId: null }

    await expect(new CommandBus().execute(commandId, {
      input,
      ctx,
      skipCacheInvalidation: true,
    })).rejects.toMatchObject({ status: 401 })

    expect(em.findOne).not.toHaveBeenCalled()
    expect(service.writeConfig).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
  })

  test('unrestricted sudo admin with home orgB can write a sudo config for orgA', async () => {
    const orgA = '44444444-4444-4444-8444-444444444444'
    const orgB = '33333333-3333-4333-8333-333333333333'
    const { ctx, record, service } = buildBusContext('security.sudo.config.update', {
      id: configId,
      data: { isEnabled: false },
    })
    record.organizationId = orgA
    ctx.auth = { sub: 'user-1', tenantId, orgId: orgB }

    await expect(new CommandBus().execute('security.sudo.config.update', {
      input: { id: configId, data: { isEnabled: false } },
      ctx,
      skipCacheInvalidation: true,
    })).resolves.toMatchObject({ result: { ok: true } })

    expect(service.writeConfig).toHaveBeenCalledWith(
      configId,
      { tenantId, organizationId: null, isSuperAdmin: false, allowedOrganizationIds: null },
      expect.anything(),
      expect.anything(),
    )
  })

  test('create rejects an organization belonging to another tenant before persisting or auditing', async () => {
    const foreignOrgId = '55555555-5555-4555-8555-555555555555'
    const ownOrgId = '33333333-3333-4333-8333-333333333333'
    const { ctx, em, logs, service } = buildBusContext('security.sudo.config.create', {
      tenantId,
      organizationId: foreignOrgId,
      targetIdentifier: 'security.foreign.org.create',
      isEnabled: true,
    })
    jest.mocked(service.createConfig).mockRestore()
    jest.mocked(emitSecurityEvent).mockClear()

    await expect(new CommandBus().execute('security.sudo.config.create', {
      input: {
        tenantId,
        organizationId: foreignOrgId,
        targetIdentifier: 'security.foreign.org.create',
        isEnabled: true,
      },
      ctx,
      skipCacheInvalidation: true,
    })).rejects.toMatchObject({ statusCode: 404 })

    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitSecurityEvent).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()

    // Control: own-tenant organization succeeds
    em.persist.mockClear()
    const created = await new CommandBus().execute('security.sudo.config.create', {
      input: {
        tenantId,
        organizationId: ownOrgId,
        targetIdentifier: 'security.own.org.create',
        isEnabled: true,
      },
      ctx,
      skipCacheInvalidation: true,
    })
    expect(created.result).toMatchObject({ id: expect.any(String) })
    expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: ownOrgId,
      targetIdentifier: 'security.own.org.create',
    }))
  })

  test('update rejects moving a sudo config to a foreign tenant organization before flushing or auditing', async () => {
    const foreignOrgId = '55555555-5555-4555-8555-555555555555'
    const { ctx, record, tx, logs } = buildBusContext('security.sudo.config.update', {
      id: configId,
      data: { organizationId: foreignOrgId },
    })
    const before = captureSudoConfigSnapshot(record)
    jest.mocked(emitSecurityEvent).mockClear()

    await expect(new CommandBus().execute('security.sudo.config.update', {
      input: { id: configId, data: { organizationId: foreignOrgId } },
      ctx,
      skipCacheInvalidation: true,
    })).rejects.toMatchObject({ statusCode: 404 })

    expect(tx.flush).not.toHaveBeenCalled()
    expect(emitSecurityEvent).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
    expect(captureSudoConfigSnapshot(record)).toEqual(before)
  })

  test.each(writeCommands)('$commandId denies restricted tenant-wide writes before locking or side effects even with an unrestricted companion role', async ({ commandId, input }) => {
    const { ctx, em, record, tx, logs, service, rbacService } = buildBusContext(commandId, input)
    em.find.mockResolvedValue([{ id: 'org-1', ancestorIds: [] }])
    rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: null })
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (organizations) => organizations
        .filter((organization) => organization.id === 'org-1')
        .map((organization) => organization.id),
    })
    const before = captureSudoConfigSnapshot(record)
    jest.mocked(emitSecurityEvent).mockClear()

    await expect(new CommandBus().execute(commandId, {
      input: { ...input, expectedUpdatedAt: record.updatedAt.toISOString() }, ctx, skipCacheInvalidation: true,
    })).rejects.toMatchObject({ statusCode: 403 })

    expect(service.writeConfig).not.toHaveBeenCalled()
    expect(tx.findOne).not.toHaveBeenCalled()
    expect(tx.flush).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
    expect(emitSecurityEvent).not.toHaveBeenCalled()
    expect(captureSudoConfigSnapshot(record)).toEqual(before)
  })

  test.each(commands)('$commandId refuses historical undo before claiming or mutating', async ({ commandId, input }) => {
    const { ctx, em, record, logs, service, historicalLog } = buildBusContext(commandId, input)
    const originalRecord = { ...record }

    await expect(new CommandBus().undo(historicalLog.undoToken, ctx)).rejects.toThrow(`Command ${commandId} is not undoable`)

    expect(logs.findByUndoToken).toHaveBeenCalledWith(historicalLog.undoToken)
    expect(logs.claimForUndo).not.toHaveBeenCalled()
    expect(logs.markUndone).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(service.createConfig).not.toHaveBeenCalled()
    expect(service.writeConfig).not.toHaveBeenCalled()
    expect(record).toEqual(originalRecord)
    expect(historicalLog.executionState).toBe('done')
  })

  test.each(commands)('$commandId refuses historical redo before snapshots, claims or mutations', async ({ commandId, input }) => {
    const { ctx, em, record, logs, service, historicalLog } = buildBusContext(commandId, input)
    historicalLog.executionState = 'undone'
    const originalRecord = { ...record }

    await expect(new CommandBus().execute(commandId, {
      input,
      ctx,
      redoLogEntry: historicalLog,
      skipCacheInvalidation: true,
    })).rejects.toMatchObject({ status: 403, message: 'Forbidden' })

    await expect(new CommandBus().execute(commandId, {
      input,
      ctx: { ...ctx, auth: null, systemActor: true },
      redoLogEntry: historicalLog,
      skipCacheInvalidation: true,
    })).rejects.toThrow('[internal] Sudo configuration commands do not support replay')

    expect(logs.claimForRedo).not.toHaveBeenCalled()
    expect(logs.log).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(service.createConfig).not.toHaveBeenCalled()
    expect(service.writeConfig).not.toHaveBeenCalled()
    expect(record).toEqual(originalRecord)
    expect(historicalLog.executionState).toBe('undone')
  })
})
