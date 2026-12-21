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
import { executePendingActionReconcile } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-reconcile'
import { AI_RAW_TOOL_AGENT_ID, AiPendingActionStateError } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-types'

test('stale executing actions can be reconciled after audit verification without blind replay', async () => {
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

  try {
    await orm.schema.create()
    await orm.em.getConnection().execute('create table encryption_maps (like public.encryption_maps)')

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

    // Explicit audit-verified reconciliation as not_applied moves executing -> failed and unlocks fresh proposal.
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

    // A late handler completion after reconciliation must not overwrite the reconciled outcome
    // or emit a second ai.action.confirmed event.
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
    const lateEvents: string[] = []
    const execution = executePendingActionConfirm({
      action: lateRow,
      agent: null,
      repo: repo(),
      now: claimTime,
      ctx: { ...scope, container, isSuperAdmin: false, userFeatures: ['ai_assistant.pending_actions.approve'] },
      emitEvent: async (eventId) => {
        lateEvents.push(eventId)
      },
      tool: {
        name: lateInput.toolName,
        description: 'Slow handler',
        isMutation: true,
        inputSchema: z.object({}),
        requiredFeatures: ['ai_assistant.pending_actions.approve'],
        handler: async () => {
          started.resolve()
          await finish.promise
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
    const reconciledLate = await executePendingActionReconcile({
      action: liveExecuting,
      ctx: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: approverId, container },
      outcome: 'not_applied',
      auditVerified: true,
      reason: 'Reconciled before late completion',
      repo: repo(),
      emitEvent,
      now: staleCheck,
      staleAfterSeconds: 1800,
    })
    expect(reconciledLate.ok).toBe(true)
    finish.resolve()
    const lateResult = await execution
    expect(lateResult.ok).toBe(false)
    expect(lateEvents).toHaveLength(0)
    expect(await repo().getByIdForApprover(
      lateRow.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: approverId, canApproveAny: true },
    )).toMatchObject({
      status: 'failed',
      executionResult: {
        error: { code: 'reconciled_not_applied', message: 'Reconciled before late completion' },
        reconciliation: { outcome: 'not_applied', auditVerified: true },
      },
    })
  } finally {
    await container.dispose()
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
