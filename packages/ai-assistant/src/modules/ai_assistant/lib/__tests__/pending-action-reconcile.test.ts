const requestHeaders = { acceptLanguage: '' }

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => ({
    get: (name: string) => (name.toLowerCase() === 'accept-language' ? requestHeaders.acceptLanguage : null),
  }),
}))

import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AiPendingAction } from '../../data/entities'
import type { AiPendingActionRepository } from '../../data/repositories/AiPendingActionRepository'
import enTranslations from '../../i18n/en.json'
import plTranslations from '../../i18n/pl.json'
import {
  AiPendingActionExecutionActiveError,
  runWithInProcessPendingActionExecutionLease,
} from '../pending-action-execution-lease'
import {
  AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS,
  AI_PENDING_ACTION_EXECUTING_STALE_ENV_VAR,
  AiPendingActionStateError,
  resolveAiPendingActionExecutingStaleSeconds,
  type AiPendingActionStatus,
} from '../pending-action-types'
import {
  evaluateExecutingReconciliation,
  executePendingActionReconcile,
  PENDING_ACTION_RECONCILED_NOT_APPLIED_CODE,
} from '../pending-action-reconcile'

type Row = AiPendingAction & Record<string, unknown>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const APPROVER_ID = '44444444-4444-4444-8444-444444444444'

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: overrides.id ?? 'pa-exec-1',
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
    idempotencyKey: 'idem-exec-1',
    createdByUserId: USER_ID,
    channel: 'mcp',
    apiKeyId: null,
    correlationId: 'corr-123',
    createdAt: new Date('2026-04-18T09:50:00.000Z'),
    expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    resolvedAt: new Date('2026-04-18T10:00:00.000Z'),
    resolvedByUserId: USER_ID,
    ...overrides,
  } as Row
}

function makeRepoStub(
  initial: Row,
  options: { raceStatus?: AiPendingActionStatus; executionActive?: boolean } = {},
) {
  const row = { ...initial }
  const setStatus = jest.fn(
    async (
      id: string,
      nextStatus: AiPendingActionStatus,
      _scope: unknown,
      extra?: Record<string, unknown>,
    ) => {
      if (id !== row.id) throw new Error(`not found: ${id}`)
      if (options.executionActive && extra?.requireExecutionIdle === true) {
        throw new AiPendingActionExecutionActiveError(id)
      }
      if (options.raceStatus) {
        row.status = options.raceStatus
        throw new AiPendingActionStateError(options.raceStatus, nextStatus)
      }
      if (extra?.expectedStatus && row.status !== extra.expectedStatus) {
        throw new AiPendingActionStateError(row.status, nextStatus)
      }
      row.status = nextStatus
      row.resolvedAt = (row.resolvedAt ?? (extra?.now as Date | undefined) ?? new Date()) as Date
      if (extra && 'resolvedByUserId' in extra) {
        row.resolvedByUserId = (extra.resolvedByUserId ?? null) as string | null
      }
      if (extra && 'executionResult' in extra) {
        row.executionResult = (extra.executionResult ?? null) as AiPendingAction['executionResult']
      }
      return { ...row }
    },
  )
  const getByIdForApprover = jest.fn(async () => ({ ...row }))
  return {
    repo: { setStatus, getByIdForApprover } as unknown as AiPendingActionRepository,
    setStatus,
    getByIdForApprover,
    getCurrent: () => row,
  }
}

const makeContainer = () => ({
  resolve: () => {
    throw new Error('unexpected container.resolve')
  },
})

describe('resolveAiPendingActionExecutingStaleSeconds', () => {
  it('defaults conservatively when unset or invalid', () => {
    expect(resolveAiPendingActionExecutingStaleSeconds({})).toBe(
      AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS,
    )
    expect(
      resolveAiPendingActionExecutingStaleSeconds({
        [AI_PENDING_ACTION_EXECUTING_STALE_ENV_VAR]: '0',
      }),
    ).toBe(AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS)
    expect(
      resolveAiPendingActionExecutingStaleSeconds({
        [AI_PENDING_ACTION_EXECUTING_STALE_ENV_VAR]: 'not-a-number',
      }),
    ).toBe(AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS)
  })

  it('accepts positive integer overrides', () => {
    expect(
      resolveAiPendingActionExecutingStaleSeconds({
        [AI_PENDING_ACTION_EXECUTING_STALE_ENV_VAR]: '3600',
      }),
    ).toBe(3600)
  })
})

describe('evaluateExecutingReconciliation', () => {
  it('returns null for non-executing statuses', () => {
    expect(evaluateExecutingReconciliation(makeRow({ status: 'pending' }))).toBeNull()
    expect(evaluateExecutingReconciliation(makeRow({ status: 'confirmed' }))).toBeNull()
    expect(evaluateExecutingReconciliation(makeRow({ status: 'failed' }))).toBeNull()
    expect(evaluateExecutingReconciliation(makeRow({ status: 'cancelled' }))).toBeNull()
    expect(evaluateExecutingReconciliation(makeRow({ status: 'expired' }))).toBeNull()
  })

  it('reports non-stale executing rows as ineligible with retryAfterSeconds', () => {
    const row = makeRow({ resolvedAt: new Date('2026-04-18T10:00:00.000Z') })
    const state = evaluateExecutingReconciliation(row, {
      now: new Date('2026-04-18T10:05:00.000Z'),
      staleAfterSeconds: 1800,
      canReconcile: true,
    })
    expect(state).toEqual({
      eligible: false,
      stale: false,
      executionActive: false,
      startedAt: '2026-04-18T10:00:00.000Z',
      staleAfterSeconds: 1800,
      ageSeconds: 300,
      retryAfterSeconds: 1500,
      correlationId: 'corr-123',
      canReconcile: true,
    })
  })

  it('marks stale rows ineligible while executionActive is true', () => {
    const row = makeRow({ resolvedAt: new Date('2026-04-18T10:00:00.000Z') })
    const state = evaluateExecutingReconciliation(row, {
      now: new Date('2026-04-18T10:40:00.000Z'),
      staleAfterSeconds: 1800,
      canReconcile: true,
      executionActive: true,
    })
    expect(state).toMatchObject({
      eligible: false,
      stale: true,
      executionActive: true,
      canReconcile: true,
    })
  })

  it('falls back to createdAt when resolvedAt is null', () => {
    const row = makeRow({
      createdAt: new Date('2026-04-18T09:00:00.000Z'),
      resolvedAt: null,
      correlationId: '   ',
    })
    const state = evaluateExecutingReconciliation(row, {
      now: new Date('2026-04-18T09:30:00.000Z'),
      staleAfterSeconds: 1800,
    })
    expect(state).toMatchObject({
      eligible: true,
      stale: true,
      startedAt: '2026-04-18T09:00:00.000Z',
      ageSeconds: 1800,
      retryAfterSeconds: 0,
      correlationId: null,
      canReconcile: false,
    })
  })
})

describe('executePendingActionReconcile', () => {
  beforeAll(() => {
    registerModules([
      {
        id: 'ai_assistant',
        translations: {
          en: enTranslations,
          pl: plTranslations,
        },
      },
    ] as Parameters<typeof registerModules>[0])
  })

  beforeEach(() => {
    requestHeaders.acceptLanguage = ''
  })

  const staleNow = new Date('2026-04-18T10:31:00.000Z')
  const freshNow = new Date('2026-04-18T10:05:00.000Z')
  const ctx = {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    userId: APPROVER_ID,
    container: makeContainer(),
  }

  it('rejects reconciliation without explicit audit verification', async () => {
    const { repo, setStatus } = makeRepoStub(makeRow())
    const result = await executePendingActionReconcile({
      action: makeRow(),
      ctx,
      outcome: 'not_applied',
      auditVerified: false,
      repo,
      now: staleNow,
    })
    expect(result).toMatchObject({ ok: false, status: 400, code: 'audit_verification_required' })
    expect(setStatus).not.toHaveBeenCalled()
  })

  it('rejects reconciliation when the executing row is not yet stale', async () => {
    const row = makeRow()
    const { repo, setStatus } = makeRepoStub(row)
    const result = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: true,
      repo,
      now: freshNow,
      staleAfterSeconds: 1800,
    })
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'execution_not_stale',
      extra: { retryAfterSeconds: 1500, staleAfterSeconds: 1800 },
    })
    expect(setStatus).not.toHaveBeenCalled()
  })

  it('rejects non-executing rows and executing rows that already have an executionResult', async () => {
    const pendingRow = makeRow({ status: 'pending' })
    const stub1 = makeRepoStub(pendingRow)
    expect(
      await executePendingActionReconcile({
        action: pendingRow,
        ctx,
        outcome: 'not_applied',
        auditVerified: true,
        repo: stub1.repo,
        now: staleNow,
      }),
    ).toMatchObject({ ok: false, status: 409, code: 'invalid_status' })

    const withResult = makeRow({ executionResult: { recordId: 'p-1' } })
    const stub2 = makeRepoStub(withResult)
    expect(
      await executePendingActionReconcile({
        action: withResult,
        ctx,
        outcome: 'applied',
        auditVerified: true,
        repo: stub2.repo,
        now: staleNow,
      }),
    ).toMatchObject({ ok: false, status: 409, code: 'invalid_status' })
    expect(stub2.setStatus).not.toHaveBeenCalled()
  })

  it('reconciles a stale executing row as not_applied into terminal failed and emits ai.action.confirmed', async () => {
    const row = makeRow()
    const { repo, setStatus } = makeRepoStub(row)
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const result = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: true,
      reason: '  Checked audit log: no mutation committed  ',
      repo,
      emitEvent,
      now: staleNow,
      staleAfterSeconds: 1800,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.action.status).toBe('failed')
    expect(result.executionResult).toEqual({
      error: {
        code: PENDING_ACTION_RECONCILED_NOT_APPLIED_CODE,
        message: 'Checked audit log: no mutation committed',
      },
      reconciliation: {
        outcome: 'not_applied',
        auditVerified: true,
        reconciledByUserId: APPROVER_ID,
        reconciledAt: staleNow.toISOString(),
        reason: 'Checked audit log: no mutation committed',
      },
    })
    expect(setStatus).toHaveBeenCalledWith(
      row.id,
      'failed',
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: APPROVER_ID, canApproveAny: true },
      expect.objectContaining({
        expectedStatus: 'executing',
        requireExecutionIdle: true,
        resolvedByUserId: APPROVER_ID,
        now: staleNow,
      }),
    )
    expect(emitEvent).toHaveBeenCalledWith(
      'ai.action.confirmed',
      expect.objectContaining({
        pendingActionId: row.id,
        status: 'failed',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resolvedByUserId: APPROVER_ID,
      }),
    )
  })

  it('populates a non-empty fallback message when not_applied omits a reason', async () => {
    const row = makeRow()
    const { repo } = makeRepoStub(row)
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const result = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: true,
      repo,
      emitEvent,
      now: staleNow,
      staleAfterSeconds: 1800,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.executionResult.error?.code).toBe(PENDING_ACTION_RECONCILED_NOT_APPLIED_CODE)
    expect(result.executionResult.error?.message).toBe('Reconciled as not applied')
    expect(result.executionResult.reconciliation?.reason).toBeUndefined()
  })

  it('reconciles a stale executing row as applied into terminal confirmed with recordId', async () => {
    const row = makeRow()
    const { repo, setStatus } = makeRepoStub(row)
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const result = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'applied',
      auditVerified: true,
      recordId: '  p-1  ',
      commandName: 'catalog.product.update',
      reason: 'Audit entry #42 confirms write',
      repo,
      emitEvent,
      now: staleNow,
      staleAfterSeconds: 1800,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.action.status).toBe('confirmed')
    expect(result.executionResult).toEqual({
      recordId: 'p-1',
      commandName: 'catalog.product.update',
      reconciliation: {
        outcome: 'applied',
        auditVerified: true,
        reconciledByUserId: APPROVER_ID,
        reconciledAt: staleNow.toISOString(),
        reason: 'Audit entry #42 confirms write',
      },
    })
    expect(setStatus).toHaveBeenCalledWith(row.id, 'confirmed', expect.anything(), expect.anything())
    expect(emitEvent).toHaveBeenCalledTimes(1)
  })

  it('returns 409 invalid_status without overwriting when a real handler completes first', async () => {
    const row = makeRow()
    const { repo } = makeRepoStub(row, { raceStatus: 'confirmed' })
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const result = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: true,
      repo,
      emitEvent,
      now: staleNow,
    })

    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'invalid_status',
      extra: { status: 'confirmed' },
    })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('refuses reconciliation with 409 execution_still_active when an in-process or cross-process lease is held', async () => {
    const row = makeRow({ id: 'pa-active-lease-1' })
    const stub1 = makeRepoStub(row)
    const emitEvent = jest.fn().mockResolvedValue(undefined)

    const inProcessResult = await runWithInProcessPendingActionExecutionLease(
      { tenantId: TENANT_ID, pendingActionId: row.id },
      () =>
        executePendingActionReconcile({
          action: row,
          ctx,
          outcome: 'not_applied',
          auditVerified: true,
          repo: stub1.repo,
          emitEvent,
          now: staleNow,
          staleAfterSeconds: 1800,
        }),
    )
    expect(inProcessResult).toMatchObject({
      ok: false,
      status: 409,
      code: 'execution_still_active',
      message: enTranslations['ai_assistant.pendingActions.errors.execution_still_active'],
    })
    expect(stub1.setStatus).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()

    const stub2 = makeRepoStub(row, { executionActive: true })
    const dbLeaseResult = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: true,
      repo: stub2.repo,
      emitEvent,
      now: staleNow,
      staleAfterSeconds: 1800,
    })
    expect(dbLeaseResult).toMatchObject({
      ok: false,
      status: 409,
      code: 'execution_still_active',
    })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('localizes reconciliation error messages while preserving machine-readable codes', async () => {
    requestHeaders.acceptLanguage = 'pl'
    const row = makeRow()
    const { repo } = makeRepoStub(row)

    const unverified = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: false,
      repo,
      now: staleNow,
    })
    expect(unverified).toMatchObject({
      ok: false,
      status: 400,
      code: 'audit_verification_required',
      message: plTranslations['ai_assistant.pendingActions.errors.audit_verification_required'],
    })

    const notStale = await executePendingActionReconcile({
      action: row,
      ctx,
      outcome: 'not_applied',
      auditVerified: true,
      repo,
      now: freshNow,
      staleAfterSeconds: 1800,
    })
    expect(notStale).toMatchObject({
      ok: false,
      status: 409,
      code: 'execution_not_stale',
      message: plTranslations['ai_assistant.pendingActions.errors.execution_not_stale_detail'].replace(
        '{seconds}',
        '1800',
      ),
    })
  })

  it('reports event emit failures to telemetry without failing the persisted reconciliation', async () => {
    const row = makeRow()
    const { repo } = makeRepoStub(row)
    const emitError = new Error('event bus down')
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    try {
      const result = await executePendingActionReconcile({
        action: row,
        ctx,
        outcome: 'not_applied',
        auditVerified: true,
        repo,
        emitEvent: async () => {
          throw emitError
        },
        now: staleNow,
      })
      expect(result.ok).toBe(true)
      expect(report).toHaveBeenCalledWith(emitError, {
        module: 'ai_assistant',
        code: 'ai_assistant.pending_action_reconcile_emit_failed',
      })
    } finally {
      unregister()
    }
  })
})
