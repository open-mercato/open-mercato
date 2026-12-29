import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AiMcpToolPolicy } from '../../data/entities'
import {
  MCP_TOOL_POLICY_MANAGE_FEATURE,
  MCP_TOOL_POLICY_SAVE_COMMAND_ID,
  saveMcpToolPolicyCommand,
  type McpToolPolicyUndoPayload,
} from '../mcp-tool-policies'

const emitEventMock = jest.fn()
const lifetimeCallbacks = new Set<(outcome: 'committed' | 'rolled_back') => void | Promise<void>>()
let lifetimeActive = false

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('../../events', () => ({
  emitAiAssistantEvent: (...args: unknown[]) => emitEventMock(...args),
}))

jest.mock('@open-mercato/shared/lib/commands', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands')
  return {
    ...actual,
    getTransactionLifetime: () => (lifetimeActive ? { active: true } : undefined),
    onTransactionLifetimeComplete: (
      _em: unknown,
      cb: (outcome: 'committed' | 'rolled_back') => void | Promise<void>,
    ) => {
      lifetimeCallbacks.add(cb)
    },
  }
})

type Row = AiMcpToolPolicy

function makeStore() {
  const rows: Row[] = []
  let inTx = false

  function matchesWhere(row: Row, where: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(where)) {
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((branch) => matchesWhere(row, branch as Record<string, unknown>))) return false
        continue
      }
      const val = (row as unknown as Record<string, unknown>)[key]
      if (cond === null) {
        if (val !== null && val !== undefined) return false
      } else if (val !== cond) {
        return false
      }
    }
    return true
  }

  const em: Record<string, unknown> = {
    isInTransaction: () => inTx,
    execute: jest.fn(async () => [{ locked: true }]),
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>, options?: { orderBy?: { updatedAt?: 'DESC' }; limit?: number }) => {
      let matched = rows.filter((r) => matchesWhere(r, where))
      if (options?.orderBy?.updatedAt === 'DESC') {
        matched = [...matched].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      }
      if (options?.limit != null) matched = matched.slice(0, options.limit)
      return matched
    }),
    create: jest.fn((_entity: unknown, data: Partial<Row>) =>
      Object.assign(new AiMcpToolPolicy(), {
        id: `row-${rows.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        ...data,
      }),
    ),
    persist: jest.fn((entity: Row) => {
      if (!rows.includes(entity)) rows.push(entity)
      return em
    }),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => {
      const prev = inTx
      inTx = true
      try {
        return await fn(em as unknown as EntityManager)
      } finally {
        inTx = prev
      }
    }),
    fork: jest.fn(() => em),
  }

  return {
    em: em as unknown as EntityManager,
    rows,
    setInTx: (value: boolean) => {
      inTx = value
    },
  }
}

function makeCtx(params: {
  em: EntityManager
  transactionalEm?: EntityManager
  cache?: { deleteByTags: jest.Mock }
  tenantId?: string
  orgId?: string | null
  selectedOrganizationId?: string | null
  userId?: string
  hasManageFeature?: boolean
  unrestricted?: boolean
}): CommandRuntimeContext {
  const rbacService = {
    userHasAllFeaturesWithEntityManager: jest.fn(async () => params.hasManageFeature ?? true),
    resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: params.unrestricted ?? true })),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return params.em
      if (name === 'rbacService') return rbacService
      if (name === 'cache') return params.cache ?? null
      return null
    },
  } as unknown as AwilixContainer

  return {
    container,
    auth: {
      sub: params.userId ?? 'user-1',
      tenantId: params.tenantId ?? 'tenant-1',
      orgId: params.orgId ?? null,
    },
    organizationScope: {
      tenantId: params.tenantId ?? 'tenant-1',
      selectedId: params.selectedOrganizationId ?? null,
      filterIds: null,
      allowedIds: null,
    },
    selectedOrganizationId: params.selectedOrganizationId ?? null,
    tenantId: params.tenantId ?? 'tenant-1',
    transactionalEm: params.transactionalEm,
  } as unknown as CommandRuntimeContext
}

describe('saveMcpToolPolicyCommand', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    emitEventMock.mockReset()
    lifetimeCallbacks.clear()
    lifetimeActive = false
    delete process.env.OM_MCP_MUTATION_MODE
    delete process.env.OM_MCP_MAX_MUTATION_MODE
  })

  afterAll(() => {
    process.env = savedEnv
  })

  it('executes patch, builds undo log snapshot, returns skipLog on no-op, and invalidates cache + emits event', async () => {
    const store = makeStore()
    const cache = { deleteByTags: jest.fn(async () => undefined) }
    const ctx = makeCtx({ em: store.em, cache, selectedOrganizationId: 'org-1' })

    expect(saveMcpToolPolicyCommand.id).toBe(MCP_TOOL_POLICY_SAVE_COMMAND_ID)
    expect(saveMcpToolPolicyCommand.atomicReplay).toBe(true)

    const result = await saveMcpToolPolicyCommand.execute(
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        overrides: { 'staff.start_timer': 'direct' },
      },
      ctx,
    )

    expect(result.changed).toBe(true)
    expect(result.afterOverrides).toEqual({ 'staff.start_timer': 'direct' })
    expect(cache.deleteByTags).toHaveBeenCalledWith(['ai_assistant:mcp_tool_policies:org:tenant-1:org-1'])
    expect(emitEventMock).toHaveBeenCalledWith(
      'ai_assistant.mcp_tool_policy.updated',
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        changedTools: ['staff.start_timer'],
      }),
      { persistent: false },
    )

    const logMeta = await saveMcpToolPolicyCommand.buildLog!({
      input: { tenantId: 'tenant-1', organizationId: 'org-1' },
      result,
      ctx,
      snapshots: {},
    })
    expect(logMeta).toMatchObject({
      resourceKind: 'ai_assistant.mcp_tool_policy',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      payload: {
        undo: {
          scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
          beforeOverrides: {},
          afterOverrides: { 'staff.start_timer': 'direct' },
          expectedAfterUpdatedAt: result.updatedAt,
        },
      },
    })

    // No-op write returns { skipLog: true } (never null)
    const noopResult = await saveMcpToolPolicyCommand.execute(
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        overrides: { 'staff.start_timer': 'direct' },
      },
      ctx,
    )
    expect(noopResult.changed).toBe(false)
    const noopLog = await saveMcpToolPolicyCommand.buildLog!({
      input: { tenantId: 'tenant-1', organizationId: 'org-1' },
      result: noopResult,
      ctx,
      snapshots: {},
    })
    expect(noopLog).toEqual({ skipLog: true })
  })

  it('supports authorized undo and redo round-trip with post-commit side effects only on commit', async () => {
    const store = makeStore()
    const cache = { deleteByTags: jest.fn(async () => undefined) }
    const execCtx = makeCtx({ em: store.em, cache, selectedOrganizationId: 'org-1' })

    const saved = await saveMcpToolPolicyCommand.execute(
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        overrides: { 'staff.start_timer': 'direct' },
      },
      execCtx,
    )
    cache.deleteByTags.mockClear()
    emitEventMock.mockClear()

    const undoPayload: McpToolPolicyUndoPayload = {
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      beforeOverrides: {},
      afterOverrides: { 'staff.start_timer': 'direct' },
      expectedAfterUpdatedAt: saved.updatedAt,
    }
    const logEntry = {
      id: 'log-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      commandPayload: { undo: undoPayload },
    } as unknown as CommandUndoLogEntry

    store.setInTx(true)
    lifetimeActive = true
    const replayCtx = makeCtx({
      em: store.em,
      transactionalEm: store.em,
      cache,
      selectedOrganizationId: 'org-1',
    })

    await saveMcpToolPolicyCommand.authorizeReplay!({
      operation: 'undo',
      input: undefined,
      ctx: replayCtx,
      logEntry,
    })
    await saveMcpToolPolicyCommand.undo!({ input: undefined, ctx: replayCtx, logEntry })

    // Side effects deferred until transaction commits
    expect(cache.deleteByTags).not.toHaveBeenCalled()
    expect(emitEventMock).not.toHaveBeenCalled()

    // Rolled back outcome does not fire side effects
    for (const cb of [...lifetimeCallbacks]) await cb('rolled_back')
    expect(cache.deleteByTags).not.toHaveBeenCalled()
    expect(emitEventMock).not.toHaveBeenCalled()

    // Committed outcome fires cache invalidation + event
    for (const cb of [...lifetimeCallbacks]) await cb('committed')
    lifetimeCallbacks.clear()
    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
    expect(emitEventMock).toHaveBeenCalledTimes(1)

    // Active rows are now soft-deleted
    expect(store.rows.filter((r) => r.deletedAt === null)).toHaveLength(0)

    // Redo restores the override
    await saveMcpToolPolicyCommand.authorizeReplay!({
      operation: 'redo',
      input: undefined,
      ctx: replayCtx,
      logEntry,
    })
    const redone = await saveMcpToolPolicyCommand.redo!({
      input: { tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx: replayCtx,
      logEntry,
    })
    expect(redone.afterOverrides).toEqual({ 'staff.start_timer': 'direct' })
    expect(store.rows.filter((r) => r.deletedAt === null)).toHaveLength(1)
  })

  it('rejects replay with 403 when caller lacks mcp_policies.manage, tenant-wide authority, or tenant-wide scope on redo', async () => {
    const store = makeStore()
    store.setInTx(true)
    const saved = await saveMcpToolPolicyCommand.execute(
      {
        tenantId: 'tenant-1',
        organizationId: null,
        overrides: { 'staff.start_timer': 'direct' },
      },
      makeCtx({ em: store.em, transactionalEm: store.em, selectedOrganizationId: null }),
    )
    const logEntry = {
      id: 'log-tenant',
      tenantId: 'tenant-1',
      organizationId: null,
      commandPayload: {
        undo: {
          scope: { tenantId: 'tenant-1', organizationId: null },
          beforeOverrides: {},
          afterOverrides: { 'staff.start_timer': 'direct' },
          expectedAfterUpdatedAt: saved.updatedAt,
        } satisfies McpToolPolicyUndoPayload,
      },
    } as unknown as CommandUndoLogEntry

    // Missing mcp_policies.manage -> 403
    const noManageErr = await saveMcpToolPolicyCommand
      .authorizeReplay!({
        operation: 'undo',
        input: undefined,
        ctx: makeCtx({ em: store.em, transactionalEm: store.em, hasManageFeature: false }),
        logEntry,
      })
      .catch((err) => err)
    expect(isCrudHttpError(noManageErr)).toBe(true)
    expect((noManageErr as { status: number }).status).toBe(403)

    // Org-restricted mcp_policies.manage -> 403 tenant_wide_authority_required
    const restrictedErr = await saveMcpToolPolicyCommand
      .authorizeReplay!({
        operation: 'undo',
        input: undefined,
        ctx: makeCtx({ em: store.em, transactionalEm: store.em, hasManageFeature: true, unrestricted: false }),
        logEntry,
      })
      .catch((err) => err)
    expect(isCrudHttpError(restrictedErr)).toBe(true)
    expect((restrictedErr as { status: number; body: { code?: string } }).status).toBe(403)
    expect((restrictedErr as { body: { code?: string } }).body.code).toBe('tenant_wide_authority_required')

    // Redo of tenant-wide entry while scoped to a concrete org -> 403 tenant_wide_scope_required
    const concreteOrgRedoErr = await saveMcpToolPolicyCommand
      .authorizeReplay!({
        operation: 'redo',
        input: undefined,
        ctx: makeCtx({
          em: store.em,
          transactionalEm: store.em,
          hasManageFeature: true,
          unrestricted: true,
          selectedOrganizationId: 'org-1',
        }),
        logEntry,
      })
      .catch((err) => err)
    expect(isCrudHttpError(concreteOrgRedoErr)).toBe(true)
    expect((concreteOrgRedoErr as { status: number; body: { code?: string } }).status).toBe(403)
    expect((concreteOrgRedoErr as { body: { code?: string } }).body.code).toBe('tenant_wide_scope_required')
  })

  it('rejects superseded undo/redo with 409 and ceiling-violating replay with 400 exceeds_env_ceiling', async () => {
    const store = makeStore()
    store.setInTx(true)
    const ctx = makeCtx({ em: store.em, transactionalEm: store.em, selectedOrganizationId: 'org-1' })

    const first = await saveMcpToolPolicyCommand.execute(
      { tenantId: 'tenant-1', organizationId: 'org-1', overrides: { 'staff.start_timer': 'direct' } },
      ctx,
    )
    // Superseding write advances watermark
    await saveMcpToolPolicyCommand.execute(
      { tenantId: 'tenant-1', organizationId: 'org-1', overrides: { 'catalog.update_product': 'deny' } },
      ctx,
    )

    const staleLog = {
      id: 'log-stale',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      commandPayload: {
        undo: {
          scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
          beforeOverrides: {},
          afterOverrides: { 'staff.start_timer': 'direct' },
          expectedAfterUpdatedAt: first.updatedAt,
        } satisfies McpToolPolicyUndoPayload,
      },
    } as unknown as CommandUndoLogEntry

    const staleUndoErr = await saveMcpToolPolicyCommand
      .authorizeReplay!({ operation: 'undo', input: undefined, ctx, logEntry: staleLog })
      .catch((err) => err)
    expect(isCrudHttpError(staleUndoErr)).toBe(true)
    expect((staleUndoErr as { status: number }).status).toBe(409)

    // Tightening server ceiling to approval rejects redo that would restore direct
    process.env.OM_MCP_MAX_MUTATION_MODE = 'approval'
    const ceilingErr = await saveMcpToolPolicyCommand
      .authorizeReplay!({ operation: 'redo', input: undefined, ctx, logEntry: staleLog })
      .catch((err) => err)
    expect(isCrudHttpError(ceilingErr)).toBe(true)
    expect((ceilingErr as { status: number; body: { code?: string } }).status).toBe(400)
    expect((ceilingErr as { body: { code?: string } }).body.code).toBe('exceeds_env_ceiling')

    // Invalid ceiling env also rejects replay with 400 exceeds_env_ceiling
    process.env.OM_MCP_MAX_MUTATION_MODE = 'invalid_val'
    const invalidCeilingErr = await saveMcpToolPolicyCommand
      .authorizeReplay!({ operation: 'undo', input: undefined, ctx, logEntry: staleLog })
      .catch((err) => err)
    expect(isCrudHttpError(invalidCeilingErr)).toBe(true)
    expect((invalidCeilingErr as { status: number; body: { code?: string } }).status).toBe(400)
    expect((invalidCeilingErr as { body: { code?: string } }).body.code).toBe('exceeds_env_ceiling')
    expect(MCP_TOOL_POLICY_MANAGE_FEATURE).toBe('ai_assistant.mcp_policies.manage')
  })

  it('serializes two concurrent contenders with one winner, one 409 conflict, and a deterministic retry', async () => {
    const store = makeStore()
    store.setInTx(true)
    const ctx = makeCtx({ em: store.em, transactionalEm: store.em, selectedOrganizationId: 'org-1' })

    // Seed baseline row to establish an initial optimistic lock watermark
    const initial = await saveMcpToolPolicyCommand.execute(
      { tenantId: 'tenant-1', organizationId: 'org-1', overrides: { 'staff.start_timer': 'approval' } },
      ctx,
    )
    expect(initial.updatedAt).toBeTruthy()

    // Async mutex simulating PostgreSQL transaction-scoped advisory lock serialization
    let lockChain = Promise.resolve()
    const runSerialized = async <T,>(fn: () => Promise<T>): Promise<T> => {
      const prev = lockChain
      let release!: () => void
      lockChain = new Promise<void>((resolve) => {
        release = resolve
      })
      await prev
      try {
        // Advance clock by 2 ms between contenders so watermarks are strictly ordered
        await new Promise((resolve) => setTimeout(resolve, 2))
        return await fn()
      } finally {
        release()
      }
    }

    const [firstOutcome, secondOutcome] = await Promise.allSettled([
      runSerialized(() =>
        saveMcpToolPolicyCommand.execute(
          {
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            overrides: { 'staff.start_timer': 'direct' },
            expectedUpdatedAt: initial.updatedAt,
          },
          ctx,
        ),
      ),
      runSerialized(() =>
        saveMcpToolPolicyCommand.execute(
          {
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            overrides: { 'catalog.update_product': 'deny' },
            expectedUpdatedAt: initial.updatedAt,
          },
          ctx,
        ),
      ),
    ])

    expect(firstOutcome.status).toBe('fulfilled')
    expect(secondOutcome.status).toBe('rejected')
    const winner = (firstOutcome as PromiseFulfilledResult<Awaited<ReturnType<typeof saveMcpToolPolicyCommand.execute>>>).value
    const loserErr = (secondOutcome as PromiseRejectedResult).reason
    expect(isCrudHttpError(loserErr)).toBe(true)
    expect((loserErr as { status: number; body: { code?: string } }).status).toBe(409)
    expect((loserErr as { body: { code?: string } }).body.code).toBe('optimistic_lock_conflict')

    // Deterministic retry with winner's fresh updatedAt succeeds and preserves both overrides
    const retried = await saveMcpToolPolicyCommand.execute(
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        overrides: { 'catalog.update_product': 'deny' },
        expectedUpdatedAt: winner.updatedAt,
      },
      ctx,
    )
    expect(retried.changed).toBe(true)
    expect(retried.afterOverrides).toEqual({
      'staff.start_timer': 'direct',
      'catalog.update_product': 'deny',
    })
  })

  it('declares replayAuthorization with resolveScope and canReplay parity for org and tenant scopes', async () => {
    const policy = saveMcpToolPolicyCommand.replayAuthorization
    expect(policy).toBeDefined()
    expect(policy && 'features' in policy ? policy.features : null).toEqual(['ai_assistant.mcp_policies.manage'])
    const resolveScope = policy && 'resolveScope' in policy ? policy.resolveScope : undefined
    const canReplay = policy && 'canReplay' in policy ? policy.canReplay : undefined
    expect(typeof resolveScope).toBe('function')
    expect(typeof canReplay).toBe('function')

    const store = makeStore()
    const tenantLog = {
      id: 'log-tenant-preview',
      tenantId: 'tenant-1',
      organizationId: null,
      commandPayload: {
        undo: {
          scope: { tenantId: 'tenant-1', organizationId: null },
          beforeOverrides: {},
          afterOverrides: { 'staff.start_timer': 'direct' },
          expectedAfterUpdatedAt: null,
        } satisfies McpToolPolicyUndoPayload,
      },
    } as unknown as CommandUndoLogEntry

    const orgLog = {
      id: 'log-org-preview',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      commandPayload: {
        undo: {
          scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
          beforeOverrides: {},
          afterOverrides: { 'staff.start_timer': 'direct' },
          expectedAfterUpdatedAt: null,
        } satisfies McpToolPolicyUndoPayload,
      },
    } as unknown as CommandUndoLogEntry

    const tenantCtx = makeCtx({ em: store.em, selectedOrganizationId: null })
    const orgCtx = makeCtx({ em: store.em, selectedOrganizationId: 'org-1' })

    expect(await resolveScope!({ operation: 'undo', ctx: tenantCtx, logEntry: tenantLog, em: store.em })).toEqual({
      tenantId: 'tenant-1',
      organizationId: null,
      tenantWide: true,
    })
    expect(await resolveScope!({ operation: 'undo', ctx: orgCtx, logEntry: orgLog, em: store.em })).toEqual({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      tenantWide: false,
    })

    // Tenant-wide redo requires All Organizations selected (matches authorizeMcpToolPolicyReplay)
    expect(await canReplay!({ operation: 'redo', ctx: tenantCtx, logEntry: tenantLog, em: store.em })).toBe(true)
    expect(await canReplay!({ operation: 'redo', ctx: orgCtx, logEntry: tenantLog, em: store.em })).toBe(false)
    expect(await canReplay!({ operation: 'undo', ctx: orgCtx, logEntry: orgLog, em: store.em })).toBe(true)
  })
})
