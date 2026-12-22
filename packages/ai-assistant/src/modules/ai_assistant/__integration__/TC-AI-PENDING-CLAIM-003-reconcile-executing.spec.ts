import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { createContainer } from 'awilix'
import { z } from 'zod'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { AiPendingAction } from '@open-mercato/ai-assistant/modules/ai_assistant/data/entities'
import { AiPendingActionRepository } from '@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiPendingActionRepository'
import { executePendingActionConfirm } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-executor'
import { executePendingActionCancel } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-cancel'
import { buildPendingActionExecutionLockKey } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-execution-lease'
import { executePendingActionReconcile } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-reconcile'
import { AI_RAW_TOOL_AGENT_ID, AiPendingActionStateError } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-types'

test('stale executing actions require execution lease release before reconciliation and preserve business-effect uniqueness', async () => {
  const schema = `ai_reconcile_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [AiPendingAction],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema} -c statement_timeout=10000` },
  })
  const scope = { tenantId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() }
  const otherTenant = { tenantId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() }
  const approverId = randomUUID()
  const approverScope = { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId }
  const repo = () => new AiPendingActionRepository(orm.em.fork())
  const container = createContainer()
  const emitted: Array<{ pendingActionId: string; status: string }> = []
  const emitEvent = async (_eventId: 'ai.action.confirmed', payload: { pendingActionId: string; status: string }) => {
    emitted.push({ pendingActionId: payload.pendingActionId, status: payload.status })
  }
  const writeEffect = async (label: string) => {
    await orm.em.getConnection().execute('insert into effects (label) values (?)', [label])
  }
  const listEffects = async (): Promise<string[]> => {
    const rows = await orm.em.getConnection().execute<Array<{ label: string }>>(
      'select label from effects order by id asc',
    )
    return rows.map((row) => row.label)
  }

  try {
    await orm.schema.create()
    await orm.em.getConnection().execute('create table encryption_maps (like public.encryption_maps)')
    await orm.em.getConnection().execute('create table effects (id serial primary key, label text not null)')

    const claimTime = new Date('2026-04-18T10:00:00.000Z')
    const freshCheck = new Date('2026-04-18T10:10:00.000Z')
    const staleCheck = new Date('2026-04-18T10:35:00.000Z')
    const idemNotApplied = `it-reconcile-na-${randomUUID()}`

    const { row: notAppliedRow } = await repo().create({
      createdByUserId: scope.userId,
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp',
      toolName: 'fixture.write',
      idempotencyKey: idemNotApplied,
      normalizedInput: {},
      now: claimTime,
      ttlSeconds: 300,
    }, scope)
    await repo().setStatus(notAppliedRow.id, 'confirmed', scope, { expectedStatus: 'pending', now: claimTime })
    const executingRow = await repo().setStatus(notAppliedRow.id, 'executing', scope, { expectedStatus: 'confirmed', now: claimTime })

    // Fresh executing row refuses reconciliation, cancel, and re-proposal even past expiresAt.
    expect(await executePendingActionReconcile({
      action: executingRow,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'not_applied',
      auditVerified: true,
      repo: repo(),
      emitEvent,
      now: freshCheck,
      staleAfterSeconds: 1800,
    })).toMatchObject({ ok: false, status: 409, code: 'execution_not_stale' })

    await expect(executePendingActionCancel({
      action: executingRow,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      repo: repo(),
      emitEvent: async () => {},
      now: staleCheck,
    })).rejects.toBeInstanceOf(AiPendingActionStateError)

    expect(await repo().create({
      createdByUserId: scope.userId,
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp',
      toolName: 'fixture.write',
      idempotencyKey: idemNotApplied,
      normalizedInput: {},
      now: staleCheck,
    }, scope)).toMatchObject({ reused: true, row: { id: executingRow.id, status: 'executing' } })

    // Cross-tenant operator cannot view or reconcile the row.
    expect(await repo().getByIdForApprover(
      executingRow.id,
      { tenantId: otherTenant.tenantId, organizationId: otherTenant.organizationId },
      { userId: otherTenant.userId, canApproveAny: true },
    )).toBeNull()

    // Explicit audit-verified reconciliation of an orphaned (no live execution lease) row as
    // not_applied moves executing -> failed, releases the idempotency key, and allows a single
    // fresh replacement execution to commit its business effect.
    const reconciledNotApplied = await executePendingActionReconcile({
      action: executingRow,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'not_applied',
      auditVerified: true,
      reason: 'Audit log confirmed no write committed',
      repo: repo(),
      emitEvent,
      now: staleCheck,
      staleAfterSeconds: 1800,
    })
    expect(reconciledNotApplied.ok).toBe(true)
    expect(await repo().getById(executingRow.id, approverScope)).toBeNull()
    expect(await repo().getByIdForApprover(
      executingRow.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: approverId, canApproveAny: true },
    )).toMatchObject({
      status: 'failed',
      resolvedByUserId: approverId,
      executionResult: {
        error: { code: 'reconciled_not_applied', message: 'Audit log confirmed no write committed' },
        reconciliation: { outcome: 'not_applied', auditVerified: true, reconciledByUserId: approverId },
      },
    })
    const reproposed = await repo().create({
      createdByUserId: scope.userId,
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp',
      toolName: 'fixture.write',
      idempotencyKey: idemNotApplied,
      normalizedInput: {},
      now: staleCheck,
    }, scope)
    expect(reproposed.reused).toBe(false)
    expect(reproposed.row.id).not.toBe(executingRow.id)
    expect(reproposed.row.status).toBe('pending')

    const replacementRun = await executePendingActionConfirm({
      action: reproposed.row,
      agent: null,
      repo: repo(),
      now: staleCheck,
      ctx: { ...scope, container, isSuperAdmin: false, userFeatures: ['ai_assistant.pending_actions.approve'] },
      emitEvent: async () => {},
      tool: {
        name: 'fixture.write',
        description: 'Replacement write after crash reconciliation',
        isMutation: true,
        inputSchema: z.object({}),
        requiredFeatures: ['ai_assistant.pending_actions.approve'],
        handler: async () => {
          await writeEffect('replacement-after-crash')
          return { recordId: 'replacement-1' }
        },
      },
    })
    expect(replacementRun.ok).toBe(true)
    expect(await listEffects()).toEqual(['replacement-after-crash'])

    // Reconciling a second stale executing row as applied locks it in terminal confirmed with executionResult.
    const idemApplied = `it-reconcile-ap-${randomUUID()}`
    const { row: appliedSeed } = await repo().create({
      createdByUserId: scope.userId,
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp',
      toolName: 'fixture.write',
      idempotencyKey: idemApplied,
      normalizedInput: {},
      now: claimTime,
      ttlSeconds: 3600,
    }, scope)
    await repo().setStatus(appliedSeed.id, 'confirmed', scope, { expectedStatus: 'pending', now: claimTime })
    const appliedExecuting = await repo().setStatus(appliedSeed.id, 'executing', scope, { expectedStatus: 'confirmed', now: claimTime })
    const reconciledApplied = await executePendingActionReconcile({
      action: appliedExecuting,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'applied',
      auditVerified: true,
      recordId: 'rec-42',
      reason: 'Audit log entry #42 confirms write',
      repo: repo(),
      emitEvent,
      now: staleCheck,
      staleAfterSeconds: 1800,
    })
    expect(reconciledApplied.ok).toBe(true)
    const appliedAfter = await repo().getByIdForApprover(
      appliedExecuting.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: approverId, canApproveAny: true },
    )
    expect(appliedAfter).toMatchObject({
      status: 'confirmed',
      executionResult: {
        recordId: 'rec-42',
        reconciliation: { outcome: 'applied', auditVerified: true, reconciledByUserId: approverId },
      },
    })
    expect(emitted).toEqual([
      { pendingActionId: executingRow.id, status: 'failed' },
      { pendingActionId: appliedExecuting.id, status: 'confirmed' },
    ])

    // Re-running reconcile on an already reconciled row fails closed.
    expect(await executePendingActionReconcile({
      action: appliedAfter!,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'not_applied',
      auditVerified: true,
      repo: repo(),
      emitEvent,
      now: staleCheck,
      staleAfterSeconds: 1800,
    })).toMatchObject({ ok: false, status: 409, code: 'invalid_status' })
    expect(emitted).toHaveLength(2)

    // While a real execution is still running (even past the staleness window),
    // reconciliation MUST be refused (409 execution_still_active) and the
    // idempotency key MUST stay reserved so no replacement can duplicate the
    // business effect or leave a false not_applied audit record.
    const lateInput = {
      createdByUserId: scope.userId,
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp' as const,
      toolName: 'fixture.write',
      idempotencyKey: `it-reconcile-late-${randomUUID()}`,
      normalizedInput: {},
      now: claimTime,
      ttlSeconds: 3600,
    }
    const { row: lateRow } = await repo().create(lateInput, scope)
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const lateEvents: Array<{ eventId: string; status: string }> = []
    const execution = executePendingActionConfirm({
      action: lateRow,
      agent: null,
      repo: repo(),
      now: claimTime,
      ctx: { ...scope, container, isSuperAdmin: false, userFeatures: ['ai_assistant.pending_actions.approve'] },
      emitEvent: async (eventId, payload) => {
        lateEvents.push({ eventId, status: payload.status })
      },
      tool: {
        name: lateInput.toolName,
        description: 'Slow handler that commits a business effect after delay',
        isMutation: true,
        inputSchema: z.object({}),
        requiredFeatures: ['ai_assistant.pending_actions.approve'],
        handler: async () => {
          started.resolve()
          await finish.promise
          await writeEffect('original-slow-handler')
          return { recordId: 'late-write' }
        },
      },
    })
    await started.promise
    const liveExecuting = (await repo().getByIdForApprover(
      lateRow.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: approverId, canApproveAny: true },
    ))!
    expect(await repo().isExecutionActive({ tenantId: scope.tenantId, pendingActionId: lateRow.id })).toBe(true)

    const blockedReconcile = await executePendingActionReconcile({
      action: liveExecuting,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'not_applied',
      auditVerified: true,
      reason: 'Attempted while original handler still running',
      repo: repo(),
      emitEvent,
      now: staleCheck,
      staleAfterSeconds: 1800,
    })
    expect(blockedReconcile).toMatchObject({ ok: false, status: 409, code: 'execution_still_active' })

    // Idempotency key remains reserved while execution is live; no replacement proposal is allowed.
    expect(await repo().create({ ...lateInput, now: staleCheck }, scope)).toMatchObject({
      reused: true,
      row: { id: lateRow.id, status: 'executing' },
    })

    finish.resolve()
    const lateResult = await execution
    expect(lateResult.ok).toBe(true)
    expect(lateEvents).toEqual([{ eventId: 'ai.action.confirmed', status: 'confirmed' }])
    expect(await repo().isExecutionActive({ tenantId: scope.tenantId, pendingActionId: lateRow.id })).toBe(false)
    expect(await repo().getByIdForApprover(
      lateRow.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: approverId, canApproveAny: true },
    )).toMatchObject({
      status: 'confirmed',
      executionResult: { recordId: 'late-write' },
    })
    expect(await listEffects()).toEqual(['replacement-after-crash', 'original-slow-handler'])

    // Cross-process PostgreSQL advisory lock check: holding the session advisory
    // lock on an independent PG connection (without the in-process guard) still
    // fences reconciliation until that session releases the lock.
    const idemCrossPod = `it-reconcile-crosspod-${randomUUID()}`
    const { row: crossPodSeed } = await repo().create({
      createdByUserId: scope.userId,
      agentId: AI_RAW_TOOL_AGENT_ID,
      channel: 'mcp',
      toolName: 'fixture.write',
      idempotencyKey: idemCrossPod,
      normalizedInput: {},
      now: claimTime,
      ttlSeconds: 300,
    }, scope)
    await repo().setStatus(crossPodSeed.id, 'confirmed', scope, { expectedStatus: 'pending', now: claimTime })
    const crossPodExecuting = await repo().setStatus(crossPodSeed.id, 'executing', scope, { expectedStatus: 'confirmed', now: claimTime })
    const crossPodLockKey = buildPendingActionExecutionLockKey({
      tenantId: scope.tenantId,
      pendingActionId: crossPodExecuting.id,
    })
    const conn = orm.em.getConnection()
    const kysely = conn.getClient()
    await kysely.connection().execute(async (remoteSession) => {
      const locked = await conn.execute<Array<{ locked: boolean }>>(
        'select pg_try_advisory_lock(hashtextextended(?::text, 0)) as locked',
        [crossPodLockKey],
        'all',
        remoteSession,
      )
      expect(locked[0]?.locked).toBe(true)
      try {
        expect(await repo().isExecutionActive({ tenantId: scope.tenantId, pendingActionId: crossPodExecuting.id })).toBe(true)
        expect(await executePendingActionReconcile({
          action: crossPodExecuting,
          ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
          outcome: 'not_applied',
          auditVerified: true,
          repo: repo(),
          emitEvent,
          now: staleCheck,
          staleAfterSeconds: 1800,
        })).toMatchObject({ ok: false, status: 409, code: 'execution_still_active' })
      } finally {
        await conn.execute(
          'select pg_advisory_unlock(hashtextextended(?::text, 0))',
          [crossPodLockKey],
          'all',
          remoteSession,
        )
      }
    })
    expect(await repo().isExecutionActive({ tenantId: scope.tenantId, pendingActionId: crossPodExecuting.id })).toBe(false)
    expect(await executePendingActionReconcile({
      action: crossPodExecuting,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'not_applied',
      auditVerified: true,
      repo: repo(),
      emitEvent,
      now: staleCheck,
      staleAfterSeconds: 1800,
    })).toMatchObject({ ok: true, action: { status: 'failed' } })
  } finally {
    await container.dispose()
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
