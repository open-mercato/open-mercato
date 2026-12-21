import { NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { InboxProposal, InboxProposalAction } from '../../../../../../data/entities'
import { ACTION_EXECUTABLE_STATUSES, lockActiveProposal, reconcileCompletedAction } from '../../../../../../lib/executionEngine'
import { formatZodErrors } from '../../../../../../lib/validation'
import { resolveCache, invalidateCountsCache } from '../../../../../../lib/cache'
import {
  resolveRequestContext,
  resolveActionAndProposal,
  handleRouteError,
  isErrorResponse,
} from '../../../../../routeHelpers'

const logger = createLogger('inbox_ops')

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

const completeBodySchema = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  createdEntityId: z.string().uuid(),
  createdEntityType: z.string().trim().min(1).max(100),
})

export async function PATCH(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const resolved = await resolveActionAndProposal(new URL(req.url), ctx)
    if (isErrorResponse(resolved)) return resolved

    const { action, proposal } = resolved

    let body: Record<string, unknown>
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const parsed = completeBodySchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: `Invalid body: ${formatZodErrors(parsed.error)}` }, { status: 400 })
    }

    const em = ctx.em.fork()
    let executedAt = new Date()
    let completed = action
    const { createdEntityId, createdEntityType } = parsed.data
    const eventId = 'inbox_ops.action.executed'
    const claimed = await em.transactional(async (transaction) => {
      if (!await lockActiveProposal(transaction, proposal.id, ctx.scope)) return false
      const current = await findOneWithDecryption(transaction, InboxProposalAction, {
        id: action.id, proposalId: action.proposalId, ...ctx.scope, deletedAt: null,
      }, { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE }, ctx.scope)
      if (!current) return false
      completed = current
      if (current.status === 'executed' && current.createdEntityId === createdEntityId && current.createdEntityType === createdEntityType) {
        executedAt = current.executedAt ?? executedAt
        return 'replay'
      }
      if (!ACTION_EXECUTABLE_STATUSES.includes(current.status)) return false
      if (parsed.data.expectedUpdatedAt && current.updatedAt.getTime() !== Date.parse(parsed.data.expectedUpdatedAt)) return false
      const updated = await transaction.nativeUpdate(
        InboxProposalAction,
        {
          id: action.id,
          proposalId: action.proposalId,
          ...ctx.scope,
          status: { $in: ACTION_EXECUTABLE_STATUSES },
          deletedAt: null,
        },
        {
          status: 'executed',
          executedAt,
          executedByUserId: ctx.userId,
          createdEntityId,
          createdEntityType,
          executionError: null,
          updatedAt: executedAt,
        },
      )
      if (updated === 0) return false

      const actionLogService = tryResolve<ActionLogService>(ctx.container, 'actionLogService')
      await actionLogService?.log({
        ...ctx.scope,
        actorUserId: ctx.userId,
        commandId: eventId,
        resourceKind: `inbox_ops.${action.actionType}`,
        resourceId: action.id,
        commandPayload: { proposalId: proposal.id, actionType: action.actionType, createdEntityId, createdEntityType },
      }, transaction)
      return true
    })
    if (!claimed) {
      return NextResponse.json(
        { error: 'Action already processed' },
        { status: 409 },
      )
    }

    try {
      await reconcileCompletedAction({ ...completed, createdEntityId, createdEntityType }, ctx)
    } finally {
      try {
        if (claimed !== 'replay') await ctx.eventBus?.emit(eventId, {
          actionId: action.id,
          proposalId: proposal.id,
          actionType: action.actionType,
          createdEntityId,
          createdEntityType,
          executedByUserId: ctx.userId,
          ...ctx.scope,
        }, { ...organizationEventScope(ctx), persistent: true })
      } catch (error) {
        logger.warn('Failed to publish completed action event', { err: error, actionId: action.id })
        reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.action_executed_emit_failed' })
      }
    }

    const freshProposal = await findOneWithDecryption(
      em,
      InboxProposal,
      { id: proposal.id, deletedAt: null },
      undefined,
      ctx.scope,
    )

    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateCountsCache(cache, ctx.tenantId))

    return NextResponse.json({
      ok: true,
      action: {
        id: action.id,
        status: 'executed',
        createdEntityId,
        createdEntityType,
        executedAt,
      },
      proposal: freshProposal ? {
        id: freshProposal.id,
        status: freshProposal.status,
      } : null,
    })
  } catch (err) {
    return handleRouteError(err, 'complete action')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Complete action externally',
  methods: {
    PATCH: {
      summary: 'Mark an action as completed with an externally-created entity',
      description: 'Used when an action is fulfilled through the normal sales form instead of the execution engine. Updates the action status without running the execution engine.',
      responses: [
        { status: 200, description: 'Action marked as completed' },
        { status: 400, description: 'Invalid body' },
        { status: 404, description: 'Action not found' },
        { status: 409, description: 'Action already processed' },
      ],
    },
  },
}
