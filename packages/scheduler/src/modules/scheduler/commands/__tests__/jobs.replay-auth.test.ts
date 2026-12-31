/** @jest-environment node */
import type { CommandHandler, CommandReplayAuthorizationArgs, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization, type ReplayRbacService } from '@open-mercato/shared/lib/commands/replay-authorization'
import { z } from 'zod'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/modules/registry', () => ({
  getModules: () => [{
    id: 'scheduler_replay_fixture',
    workers: [
      { queue: 'scheduler-test', schedulerSafe: true },
      { queue: 'gated-queue', schedulerSafe: true, schedulerRequiredFeatures: ['catalog.products.manage'] },
    ],
  }],
}))

type CommandKind = 'create' | 'update' | 'delete'
type ReplayOperation = 'undo' | 'redo'

const TENANT_A = 'tenant-a'
const TENANT_B = 'tenant-b'
const ORG_A = 'org-a'
const ORG_B = 'org-b'
const JOB_ID = 'job-replay-1'

function loadCommands(setup?: () => void): Record<CommandKind, CommandHandler<unknown, unknown>> {
  let create: CommandHandler<unknown, unknown> | undefined
  let update: CommandHandler<unknown, unknown> | undefined
  let del: CommandHandler<unknown, unknown> | undefined
  jest.isolateModules(() => {
    setup?.()
    require('../jobs')
    create = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'scheduler.jobs.create')?.[0]
    update = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'scheduler.jobs.update')?.[0]
    del = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'scheduler.jobs.delete')?.[0]
  })
  if (!create || !update || !del) {
    throw new Error('[internal] Scheduler commands were not registered')
  }
  return { create, update, delete: del }
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    name: 'Operator job',
    description: null,
    scopeType: 'system',
    organizationId: null,
    tenantId: null,
    scheduleType: 'cron',
    scheduleValue: '0 0 * * *',
    timezone: 'UTC',
    targetType: 'command',
    targetQueue: null,
    targetCommand: 'scheduler.test.echo',
    targetPayload: null,
    requireFeature: null,
    isEnabled: true,
    sourceType: 'user',
    sourceModule: null,
    nextRunAt: null,
    lastRunAt: null,
    ...overrides,
  }
}

function makeLogEntry(kind: CommandKind, snapshotOverrides: Record<string, unknown> = {}): CommandUndoLogEntry {
  const base = makeSnapshot(snapshotOverrides)
  const undo = kind === 'create'
    ? { after: base }
    : kind === 'update'
      ? { before: base, after: { ...base, name: 'Updated job' } }
      : { before: base }
  return {
    resourceId: JOB_ID,
    // Simulates CommandBus backfilling the operator's selected tenant/org on system-scoped logs (#13903)
    tenantId: TENANT_A,
    organizationId: ORG_A,
    commandPayload: {
      __redoInput: kind === 'create' ? base : { id: JOB_ID, name: 'Updated job' },
      undo,
    },
    snapshotBefore: 'before' in undo ? undo.before : null,
    snapshotAfter: 'after' in undo ? undo.after : null,
  } as unknown as CommandUndoLogEntry
}

function makeEm(row: Record<string, unknown> | null) {
  const removeFlush = jest.fn().mockResolvedValue(undefined)
  const em: Record<string, unknown> = {
    fork: jest.fn(),
    findOne: jest.fn().mockResolvedValue(row),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    remove: jest.fn().mockReturnValue({ flush: removeFlush }),
    flush: jest.fn().mockResolvedValue(undefined),
    count: jest.fn().mockResolvedValue(0),
    isInTransaction: jest.fn().mockReturnValue(false),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getTransactionContext: jest.fn().mockReturnValue(undefined),
    getConnection: jest.fn().mockReturnValue({ execute: jest.fn().mockResolvedValue([]) }),
    __removeFlush: removeFlush,
  }
  ;(em.fork as jest.Mock).mockReturnValue(em)
  return em
}

function makeCtx(
  auth: Record<string, unknown> | null,
  em: Record<string, unknown>,
  options: {
    grantedQueueFeatures?: boolean
    selectedOrganizationId?: string | null
    organizationScope?: {
      tenantId: string | null
      selectedId: string | null
      filterIds: string[] | null
      allowedIds: string[] | null
    } | null
  } = {},
): CommandRuntimeContext {
  const rbacService = {
    userHasAllFeatures: jest.fn(async (_user: string, features: string[]) => features.every((feature) =>
      feature === 'scheduler.jobs.manage' || (options.grantedQueueFeatures && feature === 'catalog.products.manage'))),
  }
  const dataEngine = { emitOrmEntityEvent: jest.fn(), markOrmEntityChange: jest.fn() }
  return {
    auth,
    organizationScope: options.organizationScope,
    selectedOrganizationId: options.selectedOrganizationId ?? (auth?.orgId as string | null) ?? null,
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbacService
        if (name === 'dataEngine') return dataEngine
        throw new Error(`missing ${name}`)
      }),
    },
  } as unknown as CommandRuntimeContext
}

const commandKinds: readonly CommandKind[] = ['create', 'update', 'delete']
const operations: readonly ReplayOperation[] = ['undo', 'redo']

describe('scheduler.jobs replay authorization (issue #13903)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  describe.each(commandKinds)('scheduler.jobs.%s system-scoped guard', (kind) => {
    it.each(operations)('rejects tenant admin (including spoofed superadmin role name) with 403 on %s via authorizeReplay', async (operation) => {
      const commands = loadCommands()
      const handler = commands[kind]
      expect(handler.authorizeReplay).toBeDefined()

      const liveRow = makeSnapshot({ scopeType: 'system', tenantId: null, organizationId: null })
      const em = makeEm(liveRow)
      const ctx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A, roles: ['superadmin'] }, em)
      const logEntry = makeLogEntry(kind, { scopeType: 'system', tenantId: null, organizationId: null })

      await expect(
        handler.authorizeReplay!({
          operation,
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.remove).not.toHaveBeenCalled()
    })

    it('rejects tenant admin with 403 on direct undo invocation and performs no write', async () => {
      const commands = loadCommands()
      const handler = commands[kind]
      const liveRow = makeSnapshot({ scopeType: 'system', tenantId: null, organizationId: null })
      const em = makeEm(liveRow)
      const ctx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A, roles: ['admin'] }, em)
      const logEntry = makeLogEntry(kind, { scopeType: 'system', tenantId: null, organizationId: null })

      await expect(
        handler.undo!({ input: {}, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.remove).not.toHaveBeenCalled()
    })

    it.each([
      { label: 'superadmin with selected tenant/org', auth: { sub: 'super-1', isSuperAdmin: true, tenantId: TENANT_A, orgId: ORG_A } },
      { label: 'global superadmin', auth: { sub: 'super-1', isSuperAdmin: true, tenantId: null, orgId: null } },
    ])('allows $label on undo and redo of system-scoped job', async ({ auth }) => {
      const commands = loadCommands()
      const handler = commands[kind]
      const liveRow = makeSnapshot({ scopeType: 'system', tenantId: null, organizationId: null })
      const em = makeEm(liveRow)
      const ctx = makeCtx(auth, em)
      const logEntry = makeLogEntry(kind, { scopeType: 'system', tenantId: null, organizationId: null })

      for (const operation of operations) {
        await expect(
          handler.authorizeReplay!({
            operation,
            input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
            ctx,
            logEntry,
          } as CommandReplayAuthorizationArgs<unknown>),
        ).resolves.toBeUndefined()
      }
    })
  })

  it('rejects tenant admin with 403 on direct create.redo of a system-scoped job', async () => {
    const commands = loadCommands()
    const liveRow = makeSnapshot({ scopeType: 'system', tenantId: null, organizationId: null })
    const em = makeEm(liveRow)
    const ctx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, em)
    const logEntry = makeLogEntry('create', { scopeType: 'system', tenantId: null, organizationId: null })

    await expect(
      commands.create.redo!({ input: {}, ctx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
  })

  describe.each(commandKinds)('scheduler.jobs.%s queue-target authorization on replay', (kind) => {
    it.each(operations)('rejects tenant admin lacking queue required features with 403 on %s', async (operation) => {
      const commands = loadCommands()
      const handler = commands[kind]
      const queueOverrides = {
        scopeType: 'tenant',
        tenantId: TENANT_A,
        organizationId: null,
        targetType: 'queue',
        targetQueue: 'gated-queue',
        targetCommand: null,
      }
      const em = makeEm(makeSnapshot(queueOverrides))
      const ctx = makeCtx(
        { sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A },
        em,
        {
          grantedQueueFeatures: false,
          organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null },
        },
      )
      const logEntry = makeLogEntry(kind, queueOverrides)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
    })

    it.each(operations)('allows tenant admin holding queue required features on %s', async (operation) => {
      const commands = loadCommands()
      const handler = commands[kind]
      const queueOverrides = {
        scopeType: 'tenant',
        tenantId: TENANT_A,
        organizationId: null,
        targetType: 'queue',
        targetQueue: 'gated-queue',
        targetCommand: null,
      }
      const em = makeEm(makeSnapshot(queueOverrides))
      const ctx = makeCtx(
        { sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A },
        em,
        {
          grantedQueueFeatures: true,
          organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null },
        },
      )
      const logEntry = makeLogEntry(kind, queueOverrides)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).resolves.toBeUndefined()
    })
  })

  it('rejects invalid queue target payload with 422 on restoring undo/redo paths', async () => {
    const commands = loadCommands(() => {
      const { registerSchedulerQueuePayloadSchema } = require('../../lib/safeQueueTargets')
      registerSchedulerQueuePayloadSchema('scheduler-test', z.object({ mode: z.enum(['safe']) }))
    })
    const badQueueOverrides = {
      scopeType: 'tenant',
      tenantId: TENANT_A,
      organizationId: null,
      targetType: 'queue',
      targetQueue: 'scheduler-test',
      targetCommand: null,
      targetPayload: { mode: 'forged' },
    }
    const em = makeEm(makeSnapshot(badQueueOverrides))
    const ctx = makeCtx(
      { sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A },
      em,
      { organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null } },
    )

    await expect(
      commands.create.authorizeReplay!({
        operation: 'redo',
        input: badQueueOverrides,
        ctx,
        logEntry: makeLogEntry('create', badQueueOverrides),
      } as CommandReplayAuthorizationArgs<unknown>),
    ).rejects.toMatchObject({ status: 422 })

    await expect(
      commands.update.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx,
        logEntry: makeLogEntry('update', badQueueOverrides),
      } as CommandReplayAuthorizationArgs<unknown>),
    ).rejects.toMatchObject({ status: 422 })

    await expect(
      commands.update.authorizeReplay!({
        operation: 'redo',
        input: { id: JOB_ID, targetType: 'queue', targetQueue: 'scheduler-test', targetPayload: { mode: 'forged' } },
        ctx,
        logEntry: makeLogEntry('update', {
          ...badQueueOverrides,
          targetPayload: { mode: 'safe' },
        }),
      } as CommandReplayAuthorizationArgs<unknown>),
    ).rejects.toMatchObject({ status: 422 })

    await expect(
      commands.delete.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx,
        logEntry: makeLogEntry('delete', badQueueOverrides),
      } as CommandReplayAuthorizationArgs<unknown>),
    ).rejects.toMatchObject({ status: 422 })
  })

  it.each(operations)('rejects cross-tenant and cross-org actors on %s while allowing same-tenant control', async (operation) => {
    const commands = loadCommands()
    const orgJobOverrides = {
      scopeType: 'organization',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      targetType: 'command',
      targetCommand: 'scheduler.test.echo',
    }
    const em = makeEm(makeSnapshot(orgJobOverrides))
    const logEntry = makeLogEntry('update', orgJobOverrides)

    const otherTenantCtx = makeCtx({ sub: 'admin-b', isSuperAdmin: false, tenantId: TENANT_B, orgId: ORG_B }, em)
    await expect(
      commands.update.authorizeReplay!({
        operation,
        input: { id: JOB_ID },
        ctx: otherTenantCtx,
        logEntry,
      } as CommandReplayAuthorizationArgs<unknown>),
    ).rejects.toMatchObject({ status: 404 })

    const otherOrgCtx = makeCtx({ sub: 'admin-a', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_B }, em)
    otherOrgCtx.organizationScope = { tenantId: TENANT_A, selectedId: ORG_B, allowedIds: [ORG_B], filterIds: [ORG_B] }
    await expect(
      commands.update.authorizeReplay!({
        operation,
        input: { id: JOB_ID },
        ctx: otherOrgCtx,
        logEntry,
      } as CommandReplayAuthorizationArgs<unknown>),
    ).rejects.toMatchObject({ status: 403 })

    const sameOrgCtx = makeCtx({ sub: 'admin-a', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, em)
    await expect(
      commands.update.authorizeReplay!({
        operation,
        input: { id: JOB_ID },
        ctx: sameOrgCtx,
        logEntry,
      } as CommandReplayAuthorizationArgs<unknown>),
    ).resolves.toBeUndefined()
  })

  it('reuses ctx.transactionalEm without calling em.fork during authorizeReplay', async () => {
    const commands = loadCommands()
    const tenantJob = makeSnapshot({ scopeType: 'tenant', tenantId: TENANT_A, organizationId: null })
    const baseEm = makeEm(null)
    const txEm = makeEm(tenantJob)
    const ctx = makeCtx(
      { sub: 'admin-a', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A },
      baseEm,
      { organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null } },
    )
    ctx.transactionalEm = txEm as unknown as NonNullable<CommandRuntimeContext['transactionalEm']>

    await expect(
      commands.update.authorizeReplay!({
        operation: 'undo',
        input: { id: JOB_ID },
        ctx,
        logEntry: makeLogEntry('update', { scopeType: 'tenant', tenantId: TENANT_A, organizationId: null }),
      } as CommandReplayAuthorizationArgs<unknown>),
    ).resolves.toBeUndefined()
    expect(txEm.findOne).toHaveBeenCalled()
    expect(baseEm.fork).not.toHaveBeenCalled()
  })

  it.each(operations)('rejects an org-limited admin with 403 on %s of a tenant-wide schedule (#13945)', async (operation) => {
    const commands = loadCommands()
    const tenantOverrides = { scopeType: 'tenant', tenantId: TENANT_A, organizationId: null }
    const em = makeEm(makeSnapshot(tenantOverrides))
    const ctx = makeCtx(
      { sub: 'admin-limited', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A },
      em,
      { organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] } },
    )

    for (const kind of commandKinds) {
      const logEntry = makeLogEntry(kind, tenantOverrides)
      await expect(
        commands[kind].authorizeReplay!({
          operation,
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
    }
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('declares replayAuthorization with live-row/snapshot resolveScope', async () => {
    const commands = loadCommands()
    for (const kind of commandKinds) {
      const policy = commands[kind].replayAuthorization as {
        features?: readonly string[]
        resolveScope?: (args: {
          operation: ReplayOperation
          ctx: CommandRuntimeContext
          logEntry: CommandUndoLogEntry
          em: unknown
        }) => Promise<{ tenantId: string | null; organizationId: string | null; tenantWide?: boolean }>
      }
      expect(policy?.features).toEqual(['scheduler.jobs.manage'])
      expect(typeof policy?.resolveScope).toBe('function')

      // System-scoped job resolves to tenantId: null, tenantWide: true
      const systemEm = makeEm(makeSnapshot({ scopeType: 'system', tenantId: null, organizationId: null }))
      const systemScope = await policy.resolveScope!({
        operation: 'undo',
        ctx: makeCtx({ sub: 'super-1', isSuperAdmin: true, tenantId: TENANT_A, orgId: ORG_A }, systemEm),
        logEntry: makeLogEntry(kind, { scopeType: 'system', tenantId: null, organizationId: null }),
        em: systemEm,
      })
      expect(systemScope).toEqual({ tenantId: null, organizationId: null, tenantWide: true })

      // Tenant-scoped job resolves to organizationId: null, tenantWide: true
      const tenantEm = makeEm(makeSnapshot({ scopeType: 'tenant', tenantId: TENANT_A, organizationId: null }))
      const tenantScope = await policy.resolveScope!({
        operation: 'redo',
        ctx: makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, tenantEm),
        logEntry: makeLogEntry(kind, { scopeType: 'tenant', tenantId: TENANT_A, organizationId: null }),
        em: tenantEm,
      })
      expect(tenantScope).toEqual({ tenantId: TENANT_A, organizationId: null, tenantWide: true })

      // Org-scoped job resolves to concrete organizationId and tenantWide: false
      const orgEm = makeEm(makeSnapshot({ scopeType: 'organization', tenantId: TENANT_A, organizationId: ORG_B }))
      const orgScope = await policy.resolveScope!({
        operation: 'undo',
        ctx: makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_B }, orgEm),
        logEntry: makeLogEntry(kind, { scopeType: 'organization', tenantId: TENANT_A, organizationId: ORG_B }),
        em: orgEm,
      })
      expect(orgScope).toEqual({ tenantId: TENANT_A, organizationId: ORG_B, tenantWide: false })

      // M16: sources.length === 0 with backfilled logEntry.tenantId fails closed to global scope
      const emptyEm = makeEm(null)
      const emptyLogEntry = {
        resourceId: JOB_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: {},
        snapshotBefore: null,
        snapshotAfter: null,
      } as unknown as CommandUndoLogEntry
      const emptyCtx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, emptyEm)
      const emptyScope = await policy.resolveScope!({
        operation: 'undo',
        ctx: emptyCtx,
        logEntry: emptyLogEntry,
        em: emptyEm,
      })
      expect(emptyScope).toEqual({ tenantId: null, organizationId: null, tenantWide: true })
      const emptyEvaluated = await evaluateCommandReplayAuthorization({
        handler: commands[kind],
        operation: 'undo',
        logEntry: emptyLogEntry,
        ctx: emptyCtx,
        em: emptyEm,
        rbacService: {
          userHasAllFeatures: jest.fn(async () => true),
          loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['scheduler.jobs.manage'], organizations: [ORG_A] })),
        },
      })
      expect(emptyEvaluated.allowed).toBe(false)
      expect(emptyEvaluated.resolvedScope).toMatchObject({
        tenantId: null,
        organizationId: null,
        isTenantWide: true,
      })

      // M16: conflicting tenantIds across sources (e.g. live row vs snapshot) fails closed to global scope
      const conflictEm = makeEm(makeSnapshot({ scopeType: 'organization', tenantId: TENANT_B, organizationId: ORG_B }))
      const conflictLogEntry = makeLogEntry(kind, { scopeType: 'organization', tenantId: TENANT_A, organizationId: ORG_A })
      const conflictCtx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, conflictEm)
      const conflictScope = await policy.resolveScope!({
        operation: 'undo',
        ctx: conflictCtx,
        logEntry: conflictLogEntry,
        em: conflictEm,
      })
      expect(conflictScope).toEqual({ tenantId: null, organizationId: null, tenantWide: true })
      const conflictEvaluated = await evaluateCommandReplayAuthorization({
        handler: commands[kind],
        operation: 'undo',
        logEntry: conflictLogEntry,
        ctx: conflictCtx,
        em: conflictEm,
        rbacService: {
          userHasAllFeatures: jest.fn(async () => true),
          loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['scheduler.jobs.manage'], organizations: [ORG_A] })),
        },
      })
      expect(conflictEvaluated.allowed).toBe(false)
      expect(conflictEvaluated.resolvedScope).toMatchObject({
        tenantId: null,
        organizationId: null,
        isTenantWide: true,
      })
    }
  })

  describe.each(commandKinds)('scheduler.jobs.%s declarative replayAuthorization + target-level authorizeReplay enforcement', (kind) => {
    const orgJob = { scopeType: 'organization', tenantId: TENANT_A, organizationId: ORG_A }
    const queueJob = { ...orgJob, targetType: 'queue', targetQueue: 'gated-queue', targetCommand: null }
    const unlistedCommandJob = { ...orgJob, targetType: 'command', targetCommand: 'fixture.unlisted' }

    it('denies in evaluateCommandReplayAuthorization when missing scheduler.jobs.manage, non-superadmin targets system job, or org-restricted admin targets tenant job', async () => {
      const handler = loadCommands()[kind]

      // 1. Missing scheduler.jobs.manage
      const orgEm = makeEm(makeSnapshot(orgJob))
      const orgCtx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, orgEm)
      const orgLog = makeLogEntry(kind, orgJob)
      const missingManageRbac: ReplayRbacService = {
        userHasAllFeatures: jest.fn(async () => false),
      }
      for (const operation of operations) {
        const res = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry: orgLog,
          ctx: orgCtx,
          em: orgEm,
          rbacService: missingManageRbac,
        })
        expect(res.allowed).toBe(false)
        expect(res.reason).toBe('missing_features')
      }

      // 2. Non-superadmin targeting system-scoped job
      const systemJob = { scopeType: 'system', tenantId: null, organizationId: null }
      const systemEm = makeEm(makeSnapshot(systemJob))
      const systemCtx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, systemEm)
      const systemLog = makeLogEntry(kind, systemJob)
      const nonSuperAdminRbac: ReplayRbacService = {
        userHasAllFeatures: jest.fn(async () => true),
        loadAcl: jest.fn(async () => ({
          isSuperAdmin: false,
          features: ['scheduler.jobs.manage'],
          organizations: null,
        })),
      }
      for (const operation of operations) {
        const res = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry: systemLog,
          ctx: systemCtx,
          em: systemEm,
          rbacService: nonSuperAdminRbac,
        })
        expect(res.allowed).toBe(false)
        expect(res.reason).toBe('missing_features')
        expect(res.resolvedScope).toMatchObject({
          tenantId: null,
          organizationId: null,
          isTenantWide: true,
        })
      }

      // 3. Org-restricted admin targeting tenant-scoped job
      const tenantJob = { scopeType: 'tenant', tenantId: TENANT_A, organizationId: null }
      const tenantEm = makeEm(makeSnapshot(tenantJob))
      const tenantCtx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, tenantEm)
      const tenantLog = makeLogEntry(kind, tenantJob)
      const orgRestrictedRbac: ReplayRbacService = {
        userHasAllFeatures: jest.fn(async () => true),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: () => [ORG_A],
        })),
      }
      for (const operation of operations) {
        const res = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry: tenantLog,
          ctx: tenantCtx,
          em: tenantEm,
          rbacService: orgRestrictedRbac,
        })
        expect(res.allowed).toBe(false)
        expect(res.reason).toBe('missing_features')
        expect(res.resolvedScope).toMatchObject({
          tenantId: TENANT_A,
          organizationId: null,
          isTenantWide: true,
        })
      }
    })

    it.each([
      { label: 'queue target without its required feature', job: queueJob, grantedQueueFeatures: false, allowed: false },
      { label: 'queue target with its required feature', job: queueJob, grantedQueueFeatures: true, allowed: true },
      { label: 'command target outside the scheduler allowlist', job: unlistedCommandJob, grantedQueueFeatures: true, allowed: false },
      { label: 'allowlisted command target', job: orgJob, grantedQueueFeatures: false, allowed: true },
    ])('$label', async ({ job, grantedQueueFeatures, allowed }) => {
      const handler = loadCommands()[kind]
      const em = makeEm(makeSnapshot(job))
      const ctx = makeCtx({ sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }, em, { grantedQueueFeatures })
      const logEntry = makeLogEntry(kind, job)

      for (const operation of operations) {
        const evaluated = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry,
          ctx,
          em,
          rbacService: ctx.container.resolve<ReplayRbacService>('rbacService'),
        })
        expect(evaluated.allowed).toBe(true)
        const enforced = await handler.authorizeReplay!({
          operation,
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx,
          logEntry,
        }).then(() => true, (err: { status?: number }) => {
          expect(err).toMatchObject({ status: 403 })
          return false
        })
        expect(enforced).toBe(allowed)
      }
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.remove).not.toHaveBeenCalled()
    })
  })
})
