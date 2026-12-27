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
  AI_RAW_TOOL_AGENT_ID,
  AiPendingActionStateError,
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
    const [now] = params as [Date]
    const seen = new Set<string>()
    const out: Array<{ tenant_id: string; organization_id: string | null }> = []
    for (const row of store) {
      const expiredPending = row.status === 'pending' && row.expiresAt.getTime() < now.getTime()
      if (!expiredPending) continue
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

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: overrides.id ?? 'pa-1',
    tenantId: overrides.tenantId ?? TENANT_ID,
    organizationId: 'organizationId' in overrides ? overrides.organizationId : ORG_ID,
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'pending',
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
    idempotencyKey: overrides.idempotencyKey ?? 'idem-1',
    createdByUserId: USER_ID,
    channel: 'agent',
    apiKeyId: null,
    correlationId: null,
    createdAt: new Date('2026-04-18T10:00:00.000Z'),
    expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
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

function makeTool(handler: jest.Mock): AiToolDefinition {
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

describe('unresolved executing pending actions remain non-replayable (#5807)', () => {
  it('forbids transitioning executing back to pending, cancelled, or expired', async () => {
    expect(AI_PENDING_ACTION_ALLOWED_TRANSITIONS.executing).toEqual(['confirmed', 'failed'])

    const executingRow = makeRow({
      id: 'pa-executing',
      status: 'executing',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
    })
    const em = makeInMemoryEm([executingRow])
    const repo = new AiPendingActionRepository(em)
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID, userId: null }

    await expect(repo.setStatus('pa-executing', 'pending', scope)).rejects.toBeInstanceOf(
      AiPendingActionStateError,
    )
    await expect(repo.setStatus('pa-executing', 'cancelled', scope)).rejects.toBeInstanceOf(
      AiPendingActionStateError,
    )
    await expect(repo.setStatus('pa-executing', 'expired', scope)).rejects.toBeInstanceOf(
      AiPendingActionStateError,
    )
    expect(em.__store[0].status).toBe('executing')
  })

  it('never reaps a still-running slow handler beyond expiresAt so it completes once without replay', async () => {
    const pendingRow = makeRow({
      id: 'pa-slow',
      status: 'pending',
      expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    })
    const em = makeInMemoryEm([pendingRow])
    const repo = new AiPendingActionRepository(em)

    let releaseHandler!: () => void
    const handlerStarted = new Promise<void>((resolve) => {
      const gate = new Promise<void>((res) => {
        releaseHandler = res
      })
      void gate
      resolve()
    })
    let finishSlowCall!: (value: { recordId: string; commandName: string }) => void
    let enteredHandler!: () => void
    const handlerEntered = new Promise<void>((resolve) => {
      enteredHandler = resolve
    })
    const slowHandler = jest.fn(async () => {
      enteredHandler()
      return new Promise<{ recordId: string; commandName: string }>((resolve) => {
        finishSlowCall = resolve
      })
    })
    void handlerStarted
    void releaseHandler

    const confirmPromise = executePendingActionConfirm({
      action: pendingRow,
      agent: makeAgent(),
      tool: makeTool(slowHandler),
      ctx: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        userFeatures: ['ai_assistant.view', 'catalog.manage'],
        isSuperAdmin: false,
        container: makeContainer(em),
      },
      repo,
      emitEvent: jest.fn().mockResolvedValue(undefined),
      now: new Date('2026-04-18T10:01:00.000Z'),
    })

    await handlerEntered
    expect(em.__store[0].status).toBe('executing')

    // Cleanup runs well past expiresAt while the handler is still alive.
    const cleanupEmit = jest.fn().mockResolvedValue(undefined)
    const summary = await runPendingActionCleanup({
      em,
      repo,
      emitEvent: cleanupEmit,
      now: new Date('2026-04-18T11:00:00.000Z'),
    })
    expect(summary).toEqual({
      tenantsScanned: 0,
      rowsProcessed: 0,
      rowsExpired: 0,
      rowsSkipped: 0,
      rowsErrored: 0,
    })
    expect(em.__store[0].status).toBe('executing')
    expect(cleanupEmit).not.toHaveBeenCalled()

    // Concurrent re-confirm attempt sees executing status and does NOT invoke the handler a second time.
    expect(checkStatusAndExpiry(em.__store[0], { now: new Date('2026-04-18T11:00:00.000Z') })).toMatchObject({
      ok: false,
      status: 409,
      code: 'invalid_status',
    })
    const secondConfirm = await executePendingActionConfirm({
      action: em.__store[0],
      agent: makeAgent(),
      tool: makeTool(slowHandler),
      ctx: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        userFeatures: ['ai_assistant.view', 'catalog.manage'],
        isSuperAdmin: false,
        container: makeContainer(em),
      },
      repo,
      emitEvent: jest.fn().mockResolvedValue(undefined),
      now: new Date('2026-04-18T11:00:00.000Z'),
    })
    expect(secondConfirm.ok).toBe(false)
    expect(secondConfirm.executionResult.error?.code).toBe('execution_still_active')
    expect(secondConfirm.action.status).toBe('executing')
    expect(slowHandler).toHaveBeenCalledTimes(1)

    // Slow handler finally commits and finalizes cleanly to confirmed.
    finishSlowCall({ recordId: 'p-1', commandName: 'catalog.update' })
    const firstConfirm = await confirmPromise
    expect(firstConfirm.ok).toBe(true)
    expect(firstConfirm.action.status).toBe('confirmed')
    expect(slowHandler).toHaveBeenCalledTimes(1)
  })

  it('keeps an unresolved crashed execution non-replayable after expiry (including raw tools)', async () => {
    const crashedAgentRow = makeRow({
      id: 'pa-crashed-agent',
      status: 'executing',
      idempotencyKey: 'idem-crashed-agent',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    })
    const crashedRawRow = makeRow({
      id: 'pa-crashed-raw',
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp',
      status: 'executing',
      idempotencyKey: 'idem-crashed-raw',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    })
    const em = makeInMemoryEm([crashedAgentRow, crashedRawRow])
    const repo = new AiPendingActionRepository(em)
    const afterExpiry = new Date('2026-04-18T12:00:00.000Z')
    const ctx = { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID }

    // Cleanup does not expire or reopen crashed executing rows.
    const summary = await runPendingActionCleanup({ em, repo, now: afterExpiry })
    expect(summary.rowsExpired).toBe(0)
    expect(em.__store[0].status).toBe('executing')
    expect(em.__store[1].status).toBe('executing')

    // Re-proposing with the same idempotencyKey returns the existing executing row without superseding it.
    const agentRetry = await repo.create(
      {
        agentId: 'catalog.merchandising_assistant',
        toolName: 'catalog.update_product',
        idempotencyKey: 'idem-crashed-agent',
        createdByUserId: USER_ID,
        normalizedInput: { productId: 'p-1', title: 'New' },
        now: afterExpiry,
      },
      ctx,
    )
    expect(agentRetry.reused).toBe(true)
    expect(agentRetry.row.id).toBe('pa-crashed-agent')
    expect(agentRetry.row.status).toBe('executing')
    expect(agentRetry.row.idempotencyKey).toBe('idem-crashed-agent')

    const rawRetry = await repo.create(
      {
        agentId: AI_RAW_TOOL_AGENT_ID,
        channel: 'mcp',
        toolName: 'catalog.update_product',
        idempotencyKey: 'idem-crashed-raw',
        createdByUserId: USER_ID,
        normalizedInput: { productId: 'p-1', title: 'New' },
        now: afterExpiry,
      },
      ctx,
    )
    expect(rawRetry.reused).toBe(true)
    expect(rawRetry.row.id).toBe('pa-crashed-raw')
    expect(rawRetry.row.status).toBe('executing')
    expect(rawRetry.row.idempotencyKey).toBe('idem-crashed-raw')

    // Cancel and cleanup CAS guards both refuse transitioning an executing row.
    await expect(
      executePendingActionCancel({
        action: crashedAgentRow,
        ctx: { ...ctx, container: makeContainer(em) },
        repo,
        emitEvent: jest.fn().mockResolvedValue(undefined),
        now: afterExpiry,
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
  })

  it('enforces expectedStatus CAS guard when cleanup races a concurrent pending -> executing claim', async () => {
    const row = makeRow({
      id: 'pa-race',
      status: 'executing',
      resolvedAt: new Date('2026-04-18T10:01:00.000Z'),
      expiresAt: new Date('2026-04-18T10:05:00.000Z'),
    })
    const em = makeInMemoryEm([row])
    const repo = new AiPendingActionRepository(em)
    const cleanupScope = { tenantId: TENANT_ID, organizationId: ORG_ID, userId: null }

    await expect(
      repo.setStatus('pa-race', 'expired', cleanupScope, {
        expectedStatus: 'pending',
        now: new Date('2026-04-18T10:10:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
    expect(em.__store[0].status).toBe('executing')
  })
})
