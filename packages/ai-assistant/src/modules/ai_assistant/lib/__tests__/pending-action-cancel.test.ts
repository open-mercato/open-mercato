import type { AwilixContainer } from 'awilix'
import {
  executePendingActionCancel,
  PENDING_ACTION_CANCELLED_EVENT_ID,
  PENDING_ACTION_EXPIRED_EVENT_ID,
} from '../pending-action-cancel'
import type {
  AiActionCancelledPayload,
  AiActionExpiredPayload,
} from '../../events'
import { AiPendingActionStateError } from '../pending-action-types'
import type { AiPendingAction } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>


function makeAction(overrides: Partial<AiPendingAction> = {}): AiPendingAction {
  return {
    id: 'pa_1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    recordVersion: 'v-1',
    attachmentIds: [],
    normalizedInput: { productId: 'p-1', patch: { title: 'New' } },
    queueMode: 'inline',
    executionResult: null,
    targetEntityType: 'product',
    targetRecordId: 'p-1',
    conversationId: null,
    idempotencyKey: 'idem_1',
    createdByUserId: 'user-1',
    createdAt: new Date('2026-04-18T10:00:00.000Z'),
    expiresAt: new Date('2026-04-18T11:00:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
    ...overrides,
  } as unknown as AiPendingAction
}

function makeRepoStub(initialRow: AiPendingAction) {
  let row = { ...initialRow } as AiPendingAction & Record<string, unknown>
  const setStatus = jest.fn(
    async (_id: string, nextStatus: string, _scope: unknown, extra?: Record<string, unknown>) => {
      row = {
        ...row,
        status: nextStatus as never,
      }
      if (extra && 'executionResult' in extra) {
        row.executionResult = (extra.executionResult ?? null) as never
      }
      if (extra && 'resolvedByUserId' in extra) {
        row.resolvedByUserId = extra.resolvedByUserId as never
      }
      row.resolvedAt = ((extra?.now as Date | undefined) ?? new Date()) as never
      return row as AiPendingAction
    },
  )
  const getByIdForApprover = jest.fn(async () => row)
  return {
    setStatus,
    getByIdForApprover,
    get current() {
      return row
    },
  }
}

function makeCtx() {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: {
      resolve: (name: string) => {
        if (name === 'em') return {}
        if (name === 'eventBus') return { emitEvent: async () => {} }
        throw new Error(`unknown dep ${name}`)
      },
    } as unknown as AwilixContainer,
  }
}

describe('executePendingActionCancel', () => {
  it('atomically transitions pending → cancelled and emits typed ai.action.cancelled', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction(),
      ctx: makeCtx(),
      reason: 'Customer asked to abort',
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result.status).toBe('cancelled')
    expect(result.row.status).toBe('cancelled')
    expect(repo.setStatus).toHaveBeenCalledTimes(1)
    const [, nextStatus, , extra] = repo.setStatus.mock.calls[0]
    expect(nextStatus).toBe('cancelled')
    expect(extra).toMatchObject({
      resolvedByUserId: 'user-1',
      executionResult: {
        error: { code: 'cancelled_by_user', message: 'Customer asked to abort' },
      },
    })
    expect(emitEvent).toHaveBeenCalledTimes(1)
    const [emittedId, emittedPayload] = emitEvent.mock.calls[0] as [
      'ai.action.cancelled',
      AiActionCancelledPayload,
    ]
    expect(emittedId).toBe(PENDING_ACTION_CANCELLED_EVENT_ID)
    expect(emittedPayload).toMatchObject({
      pendingActionId: 'pa_1',
      agentId: 'catalog.merchandising_assistant',
      toolName: 'catalog.update_product',
      status: 'cancelled',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      resolvedByUserId: 'user-1',
      reason: 'Customer asked to abort',
      executionResult: {
        error: { code: 'cancelled_by_user', message: 'Customer asked to abort' },
      },
    })
    expect(typeof emittedPayload.resolvedAt).toBe('string')
  })

  it('stores an empty message when no reason is supplied (no hardcoded English copy)', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result.status).toBe('cancelled')
    const [, , , extra] = repo.setStatus.mock.calls[0]
    expect(extra).toMatchObject({
      executionResult: {
        error: { code: 'cancelled_by_user', message: '' },
      },
    })
    const [, payload] = emitEvent.mock.calls[0] as [string, AiActionCancelledPayload]
    expect(payload.reason).toBeUndefined()
  })

  it('idempotent: already-cancelled action returns row without calling setStatus or emitting', async () => {
    const cancelledAction = makeAction({ status: 'cancelled' as never })
    const repo = makeRepoStub(cancelledAction)
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const result = await executePendingActionCancel({
      action: cancelledAction,
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
    })

    expect(result.status).toBe('cancelled')
    expect(result.row).toBe(cancelledAction)
    expect(repo.setStatus).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('expired short-circuit: flips to expired and emits typed ai.action.expired', async () => {
    const expiredAction = makeAction({
      expiresAt: new Date('2020-01-01T00:00:00.000Z'),
    })
    const repo = makeRepoStub(expiredAction)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: expiredAction,
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result.status).toBe('expired')
    expect(result.row.status).toBe('expired')
    expect(repo.setStatus).toHaveBeenCalledTimes(1)
    const [, nextStatus] = repo.setStatus.mock.calls[0]
    expect(nextStatus).toBe('expired')
    expect(emitEvent).toHaveBeenCalledTimes(1)
    const [emittedId, emittedPayload] = emitEvent.mock.calls[0] as [
      'ai.action.expired',
      AiActionExpiredPayload,
    ]
    expect(emittedId).toBe(PENDING_ACTION_EXPIRED_EVENT_ID)
    expect(emittedPayload).toMatchObject({
      pendingActionId: 'pa_1',
      agentId: 'catalog.merchandising_assistant',
      toolName: 'catalog.update_product',
      status: 'expired',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      resolvedByUserId: null,
    })
    expect(typeof emittedPayload.resolvedAt).toBe('string')
    expect(typeof emittedPayload.expiresAt).toBe('string')
    expect(typeof emittedPayload.expiredAt).toBe('string')
  })

  it('swallows emit-event errors without failing the cancel', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockRejectedValue(new Error('bus down'))
    const consoleWarnSpy = testLogger.warn
    consoleWarnSpy.mockClear()
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result.status).toBe('cancelled')
    expect(consoleWarnSpy).toHaveBeenCalled()
    consoleWarnSpy.mockRestore()
  })

  it('passes expectedStatus=pending on cancel so concurrent state changes are caught atomically', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    await executePendingActionCancel({
      action: makeAction(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    const [, nextStatus, , extra] = repo.setStatus.mock.calls[0]
    expect(nextStatus).toBe('cancelled')
    expect(extra).toMatchObject({ expectedStatus: 'pending' })
  })

  it('returns cancelled without re-emitting when another cancel wins the race', async () => {
    const cancelledRow = makeAction({
      status: 'cancelled' as never,
      executionResult: { error: { code: 'cancelled_by_user', message: 'First cancel' } } as never,
    })
    const repo = makeRepoStub(cancelledRow)
    repo.setStatus.mockRejectedValueOnce(new AiPendingActionStateError('cancelled', 'cancelled'))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result).toEqual({ row: cancelledRow, status: 'cancelled' })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('returns expired without re-emitting when expiry wins the race against cancel', async () => {
    const expiredRow = makeAction({ status: 'expired' as never })
    const repo = makeRepoStub(expiredRow)
    repo.setStatus.mockRejectedValueOnce(new AiPendingActionStateError('expired', 'cancelled'))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result).toEqual({ row: expiredRow, status: 'expired' })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('rethrows AiPendingActionStateError when confirm wins the race against cancel', async () => {
    const confirmedRow = makeAction({ status: 'confirmed' as never })
    const repo = makeRepoStub(confirmedRow)
    repo.setStatus.mockRejectedValueOnce(new AiPendingActionStateError('confirmed', 'cancelled'))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    await expect(
      executePendingActionCancel({
        action: makeAction(),
        ctx: makeCtx(),
        repo: repo as unknown as never,
        emitEvent,
        now: clock,
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('reconciles a concurrent cancel or expiry when the expired short-circuit loses the lock', async () => {
    const expiredRow = makeAction({ status: 'expired' as never })
    const repo = makeRepoStub(expiredRow)
    repo.setStatus.mockRejectedValueOnce(new AiPendingActionStateError('expired', 'expired'))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction({ expiresAt: new Date('2020-01-01T00:00:00.000Z') }),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result).toEqual({ row: expiredRow, status: 'expired' })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('rethrows AiPendingActionStateError when confirm wins the lock against an expired cancel attempt', async () => {
    const confirmedRow = makeAction({ status: 'confirmed' as never })
    const repo = makeRepoStub(confirmedRow)
    repo.setStatus.mockRejectedValueOnce(new AiPendingActionStateError('confirmed', 'expired'))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    await expect(
      executePendingActionCancel({
        action: makeAction({ expiresAt: new Date('2020-01-01T00:00:00.000Z') }),
        ctx: makeCtx(),
        repo: repo as unknown as never,
        emitEvent,
        now: clock,
      }),
    ).rejects.toBeInstanceOf(AiPendingActionStateError)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('passes canApproveAny for non-agent rows when reconciling a lost cancel race', async () => {
    const mcpRow = makeAction({ channel: 'mcp' as never, status: 'expired' as never })
    const repo = makeRepoStub(mcpRow)
    repo.setStatus.mockRejectedValueOnce(new AiPendingActionStateError('expired', 'cancelled'))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const clock = new Date('2026-04-18T10:05:00.000Z')

    const result = await executePendingActionCancel({
      action: makeAction({ channel: 'mcp' as never }),
      ctx: { ...makeCtx(), canApproveAny: true },
      repo: repo as unknown as never,
      emitEvent,
      now: clock,
    })

    expect(result).toEqual({ row: mcpRow, status: 'expired' })
    expect(repo.getByIdForApprover).toHaveBeenCalledWith(
      'pa_1',
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      { userId: 'user-1', canApproveAny: true },
    )
  })
})
