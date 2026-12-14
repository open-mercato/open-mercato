import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AiPendingAction } from '../../data/entities'
import { AiPendingActionRepository } from '../../data/repositories/AiPendingActionRepository'
import { executePendingActionCancel } from '../../lib/pending-action-cancel'
import { executePendingActionConfirm } from '../../lib/pending-action-executor'
import { checkStatusAndExpiry } from '../../lib/pending-action-recheck'
import {
  AI_PENDING_ACTION_ALLOWED_TRANSITIONS,
  AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS,
  AiPendingActionStateError,
  resolveAiPendingActionExecutingStaleSeconds,
} from '../../lib/pending-action-types'
import type { AiAgentDefinition } from '../../lib/ai-agent-definition'
import type { AiToolDefinition } from '../../lib/types'
import { runPendingActionCleanup } from '../ai-pending-action-cleanup'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (em: any, entity: any, where: any, options?: any) =>
    em.findOne(entity, where, options),
  findWithDecryption: async (em: any, entity: any, where: any, options?: any) =>
    em.find(entity, where, options),
  findAndCountWithDecryption: async (em: any, entity: any, where: any, options?: any) =>
    em.findAndCount(entity, where, options),
}))

type Row = AiPendingAction & Record<string, unknown>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function matchesFilter(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === '$or' && Array.isArray(value)) {
      if (!value.some((branch) => matchesFilter(row, branch as Record<string, unknown>))) {
        return false
      }
      continue
    }
    const candidate = row[key]
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      const ops = value as Record<string, unknown>
      if ('$lt' in ops) {
        if (candidate == null) return false
        const left = candidate instanceof Date ? candidate.getTime() : Number(candidate)
        const right = ops.$lt instanceof Date ? ops.$lt.getTime() : Number(ops.$lt)
        if (!(left < right)) return false
      }
      if ('$ne' in ops) {
        if (candidate === ops.$ne) return false
      }
      continue
    }
    if ((candidate ?? null) !== (value ?? null)) return false
  }
  return true
}

function makeInMemoryEm(initialRows: Row[] = []) {
  const store: Row[] = initialRows.map((row) => ({ ...row }))
  let pendingPersist: Row | null = null
  const execute = jest.fn(async (_sql: string, params: unknown[]) => {
    const [now, cutoff] = params as [Date, Date]
    const seen = new Set<string>()
    const out: Array<{ tenant_id: string; organization_id: string | null }> = []
    for (const row of store) {
      const expiredPending = row.status === 'pending' && row.expiresAt.getTime() < now.getTime()
      const claimTime = (row.resolvedAt ?? row.createdAt).getTime()
      const staleExecuting = row.status === 'executing' && claimTime < cutoff.getTime()
      if (!expiredPending && !staleExecuting) continue
      const key = `${row.tenantId}::${row.organizationId ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ tenant_id: row.tenantId, organization_id: row.organizationId ?? null })
    }
    return out
  })

  const em: any = {
    getConnection: () => ({ execute }),
    create: (_entity: unknown, data: Record<string, unknown>) => ({
      id: `pa-${store.length + 1}`,
      ...data,
    }),
    findOne: async (_entity: unknown, where: Record<string, unknown>) =>
      store.find((row) => matchesFilter(row, where)) ?? null,
    find: async (_entity: unknown, where: Record<string, unknown>, options?: { limit?: number }) => {
      const matched = store.filter((row) => matchesFilter(row, where))
      return typeof options?.limit === 'number' ? matched.slice(0, options.limit) : matched
    },
    persist: (row: Row) => {
      pendingPersist = row
      return em
    },
    flush: async () => {
      if (!pendingPersist) return
      const idx = store.findIndex((candidate) => candidate.id === pendingPersist!.id)
      if (idx >= 0) store[idx] = pendingPersist
      else store.push(pendingPersist)
      pendingPersist = null
    },
    transactional: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(em),
    __store: store,
    __execute: execute,
  }
  return em as EntityManager & { __store: Row[]; __execute: jest.Mock }
}

function makeExecutingRow(overrides: Partial<Row> = {}): Row {
  return {
    id: overrides.id ?? 'pa-wedged-1',
    tenantId: overrides.tenantId ?? TENANT_ID,
    organizationId: 'organizationId' in overrides ? overrides.organizationId : ORG_ID,
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'executing',
    fieldDiff: [{ field: 'title', before: 'Old', after: 'New' }],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    recordVersion: 'v-1',
    attachmentIds: [],
    normalizedInput: { productId: 'p-1', title: 'New' },
    queueMode: 'inline',
    executionResult: null,
    targetEntityType: 'product',
    targetRecordId: 'p-1',
    conversationId: null,
    idempotencyKey: overrides.idempotencyKey ?? 'idem-wedged-1',
    createdByUserId: USER_ID,
    channel: 'agent',
    apiKeyId: null,
    correlationId: null,
    createdAt: new Date('2026-04-18T10:00:00.000Z'),
    expiresAt: new Date('2026-04-18T10:30:00.000Z'),
    resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
    resolvedByUserId: USER_ID,
    ...overrides,
  } as Row
}

function makeAgent(): AiAgentDefinition {
  return {
    id: 'catalog.merchandising_assistant',
    moduleId: 'catalog',
    label: 'Catalog Agent',
    description: 'Catalog assistant',
    systemPrompt: 'prompt',
    allowedTools: ['catalog.update_product'],
    readOnly: false,
    mutationPolicy: 'confirm-required',
  }
}

function makeTool(handler = jest.fn(async () => ({ recordId: 'p-1', commandName: 'catalog.update' }))): AiToolDefinition {
  return {
    name: 'catalog.update_product',
    description: 'Update product',
    inputSchema: z.object({ productId: z.string(), title: z.string() }),
    handler,
    isMutation: true,
    requiredFeatures: ['catalog.manage'],
  } as AiToolDefinition
}

function makeContainer(em: EntityManager): AwilixContainer {
  return {
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`unexpected resolve(${name})`)
    },
  } as unknown as AwilixContainer
}

describe('stale executing pending action reclaim (#5807)', () => {
  it('exposes additive recovery edges from executing and parses staleness env var safely', () => {
    expect(AI_PENDING_ACTION_ALLOWED_TRANSITIONS.executing).toEqual(
      expect.arrayContaining(['confirmed', 'failed', 'pending', 'expired']),
    )
    expect(resolveAiPendingActionExecutingStaleSeconds({})).toBe(
      AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS,
    )
    expect(
      resolveAiPendingActionExecutingStaleSeconds({ AI_PENDING_ACTION_EXECUTING_STALE_SECONDS: '120' }),
    ).toBe(120)
    expect(
      resolveAiPendingActionExecutingStaleSeconds({ AI_PENDING_ACTION_EXECUTING_STALE_SECONDS: '0' }),
    ).toBe(AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS)
    expect(
      resolveAiPendingActionExecutingStaleSeconds({ AI_PENDING_ACTION_EXECUTING_STALE_SECONDS: 'invalid' }),
    ).toBe(AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS)
  })

  it('never reaps a fresh in-flight executing row inside the staleness window', async () => {
    const freshRow = makeExecutingRow({
      id: 'pa-fresh',
      resolvedAt: new Date('2026-04-18T10:08:00.000Z'),
      expiresAt: new Date('2026-04-18T10:30:00.000Z'),
    })
    const em = makeInMemoryEm([freshRow])
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:10:00.000Z') // 120s elapsed < 300s default window

    const summary = await runPendingActionCleanup({
      em,
      emitEvent,
      now: clock,
    })

    expect(summary).toEqual({
      tenantsScanned: 0,
      rowsProcessed: 0,
      rowsExpired: 0,
      rowsReclaimed: 0,
      rowsSkipped: 0,
      rowsErrored: 0,
    })
    expect(em.__store[0].status).toBe('executing')
    expect(em.__store[0].resolvedAt).toEqual(new Date('2026-04-18T10:08:00.000Z'))
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('reclaims a stale executing row within TTL back to pending so BOTH cancel and confirm work again', async () => {
    const rowForCancel = makeExecutingRow({
      id: 'pa-reclaim-cancel',
      idempotencyKey: 'idem-cancel',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:30:00.000Z'),
    })
    const rowForConfirm = makeExecutingRow({
      id: 'pa-reclaim-confirm',
      idempotencyKey: 'idem-confirm',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:30:00.000Z'),
    })
    const em = makeInMemoryEm([rowForCancel, rowForConfirm])
    const repo = new AiPendingActionRepository(em)
    const clock = new Date('2026-04-18T10:07:00.000Z') // 360s elapsed > 300s stale window, still < expiresAt

    // While wedged in executing, neither cancel nor confirm passes checkStatusAndExpiry.
    expect(checkStatusAndExpiry(em.__store[0], { now: clock })).toMatchObject({
      ok: false,
      status: 409,
      code: 'invalid_status',
    })

    const cleanupEmit = jest.fn().mockResolvedValue(undefined)
    const summary = await runPendingActionCleanup({
      em,
      emitEvent: cleanupEmit,
      now: clock,
    })

    expect(summary).toEqual({
      tenantsScanned: 1,
      rowsProcessed: 2,
      rowsExpired: 0,
      rowsReclaimed: 2,
      rowsSkipped: 0,
      rowsErrored: 0,
    })
    // Reclaiming back to pending does not emit a terminal expiry event.
    expect(cleanupEmit).not.toHaveBeenCalled()

    const reclaimedCancel = await repo.getById('pa-reclaim-cancel', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
    })
    const reclaimedConfirm = await repo.getById('pa-reclaim-confirm', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
    })
    expect(reclaimedCancel?.status).toBe('pending')
    expect(reclaimedCancel?.resolvedAt).toBeNull()
    expect(reclaimedCancel?.resolvedByUserId).toBeNull()
    expect(reclaimedConfirm?.status).toBe('pending')
    expect(reclaimedConfirm?.resolvedAt).toBeNull()
    expect(reclaimedConfirm?.resolvedByUserId).toBeNull()

    // 1. Cancel now succeeds on the reclaimed row.
    const cancelCheck = checkStatusAndExpiry(reclaimedCancel!, { now: clock })
    expect(cancelCheck).toEqual({ ok: true })
    const cancelEmit = jest.fn().mockResolvedValue(undefined)
    const cancelResult = await executePendingActionCancel({
      action: reclaimedCancel!,
      ctx: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        container: makeContainer(em),
      },
      reason: 'Aborted after worker crash',
      repo,
      emitEvent: cancelEmit,
      now: new Date('2026-04-18T10:08:00.000Z'),
    })
    expect(cancelResult.status).toBe('cancelled')
    expect(cancelResult.row.status).toBe('cancelled')
    expect(cancelEmit).toHaveBeenCalledWith(
      'ai.action.cancelled',
      expect.objectContaining({ pendingActionId: 'pa-reclaim-cancel', status: 'cancelled' }),
    )

    // 2. Confirm also succeeds on the reclaimed row and stamps a fresh resolvedAt.
    const confirmClock = new Date('2026-04-18T10:09:00.000Z')
    const handler = jest.fn(async () => ({ recordId: 'p-1', commandName: 'catalog.update' }))
    const confirmEmit = jest.fn().mockResolvedValue(undefined)
    const confirmResult = await executePendingActionConfirm({
      action: reclaimedConfirm!,
      agent: makeAgent(),
      tool: makeTool(handler),
      ctx: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        userFeatures: ['ai_assistant.view', 'catalog.manage'],
        isSuperAdmin: false,
        container: makeContainer(em),
      },
      repo,
      emitEvent: confirmEmit,
      now: confirmClock,
    })
    expect(confirmResult.ok).toBe(true)
    expect(confirmResult.action.status).toBe('confirmed')
    expect(confirmResult.action.resolvedAt).toEqual(confirmClock)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(confirmEmit).toHaveBeenCalledWith(
      'ai.action.confirmed',
      expect.objectContaining({ pendingActionId: 'pa-reclaim-confirm', status: 'confirmed' }),
    )
  })

  it('expires a stale executing row directly when its expiresAt has already passed', async () => {
    const expiredStaleRow = makeExecutingRow({
      id: 'pa-stale-expired',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:15:00.000Z'),
      channel: 'mcp',
    })
    const em = makeInMemoryEm([expiredStaleRow])
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clearNotifications = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:20:00.000Z')

    const summary = await runPendingActionCleanup({
      em,
      emitEvent,
      clearNotifications,
      now: clock,
    })

    expect(summary).toEqual({
      tenantsScanned: 1,
      rowsProcessed: 1,
      rowsExpired: 1,
      rowsReclaimed: 0,
      rowsSkipped: 0,
      rowsErrored: 0,
    })
    expect(em.__store[0].status).toBe('expired')
    expect(em.__store[0].resolvedAt).toEqual(clock)
    expect(em.__store[0].resolvedByUserId).toBeNull()
    expect(emitEvent).toHaveBeenCalledWith(
      'ai.action.expired',
      expect.objectContaining({
        pendingActionId: 'pa-stale-expired',
        status: 'expired',
        resolvedByUserId: null,
        expiredAt: clock.toISOString(),
      }),
    )
    expect(clearNotifications).toHaveBeenCalledWith('pa-stale-expired', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('skips a stale executing row cleanly if a concurrent worker finishes it before reclaim', async () => {
    const staleRow = makeExecutingRow({
      id: 'pa-raced',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:30:00.000Z'),
    })
    const repo = {
      listExpired: jest.fn(async () => []),
      listStaleExecuting: jest.fn(async () => [staleRow]),
      setStatus: jest.fn(async () => {
        throw new AiPendingActionStateError('confirmed', 'pending')
      }),
    } as unknown as AiPendingActionRepository
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const summary = await runPendingActionCleanup({
      em: {} as EntityManager,
      repo,
      emitEvent,
      now: new Date('2026-04-18T10:10:00.000Z'),
      discoverTenants: async () => [{ tenantId: TENANT_ID, organizationId: ORG_ID }],
    })

    expect(summary).toEqual({
      tenantsScanned: 1,
      rowsProcessed: 1,
      rowsExpired: 0,
      rowsReclaimed: 0,
      rowsSkipped: 1,
      rowsErrored: 0,
    })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('clears stale failedRecords when reclaiming executing back to pending and enforces CAS expectedStatus guards', async () => {
    const staleWithErrors = makeExecutingRow({
      id: 'pa-cas-reclaim',
      failedRecords: [{ recordId: 'r-1', error: 'prior crash' }],
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:30:00.000Z'),
    })
    const em = makeInMemoryEm([staleWithErrors])
    const repo = new AiPendingActionRepository(em)
    const cleanupScope = { tenantId: TENANT_ID, organizationId: ORG_ID, userId: null }
    const userScope = { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID }

    // Pass-1 expiry CAS guard: attempting to expire with expectedStatus='pending' refuses an executing row.
    await expect(
      repo.setStatus('pa-cas-reclaim', 'expired', cleanupScope, {
        expectedStatus: 'pending',
        now: new Date('2026-04-18T10:10:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
    expect(em.__store[0].status).toBe('executing')

    // Reclaim executing -> pending succeeds and clears stale failedRecords / resolver metadata.
    const reclaimed = await repo.setStatus('pa-cas-reclaim', 'pending', cleanupScope, {
      expectedStatus: 'executing',
      now: new Date('2026-04-18T10:10:00.000Z'),
    })
    expect(reclaimed.status).toBe('pending')
    expect(reclaimed.failedRecords).toBeNull()
    expect(reclaimed.resolvedAt).toBeNull()
    expect(reclaimed.resolvedByUserId).toBeNull()

    // Executor completion CAS guard: a slow worker cannot finalize a row back to confirmed/failed
    // once it has been reclaimed to pending (expectedStatus='executing' throws StateError).
    await expect(
      repo.setStatus('pa-cas-reclaim', 'confirmed', userScope, {
        expectedStatus: 'executing',
        now: new Date('2026-04-18T10:11:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
    expect(em.__store[0].status).toBe('pending')

    // Cancel CAS guard: executePendingActionCancel refuses a row that flipped to executing after initial read.
    const pendingSnapshot = { ...reclaimed } as AiPendingAction
    em.__store[0].status = 'executing'
    await expect(
      executePendingActionCancel({
        action: pendingSnapshot,
        ctx: {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          userId: USER_ID,
          container: makeContainer(em),
        },
        reason: 'Raced cancel',
        repo,
        emitEvent: jest.fn().mockResolvedValue(undefined),
        now: new Date('2026-04-18T10:12:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
    expect(em.__store[0].status).toBe('executing')
  })
})
