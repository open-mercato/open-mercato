import type { EntityClass } from '@mikro-orm/core'
import { guardInboxMutation } from '../../../../../mutation'
import { NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { InboxDiscrepancy, InboxProposal, InboxProposalAction } from '../../../../../../data/entities'
import { resolveErrorTranslate } from '../../../../../../lib/errorTranslate'
import { getActionBlockReason } from '../../../../../../lib/actionEligibility'
import { ExecutionError } from '../../../../../../lib/executionHelpers'
import { ACTION_EXECUTABLE_STATUSES, ensureUserCanExecuteAction, lockActiveProposal, reconcileCompletedAction, RETRY_RECONCILIATION } from '../../../../../../lib/executionEngine'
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

const linkedTypes: Record<string, string> = {
  create_order: 'sales_order',
  create_quote: 'sales_quote',
  create_product: 'catalog_product',
}
const linkedEntities: Record<string, string> = {
  sales_order: 'SalesOrder', sales_quote: 'SalesQuote', catalog_product: 'CatalogProduct',
}
type LinkedEntity = { id: string; organizationId: string; tenantId: string; deletedAt: Date | null }

const reservationSchema = z.object({
  id: z.string().uuid(),
  userId: z.string(),
  status: z.enum(['pending', 'failed']),
  reservedAt: z.string(),
})
const requestSchema = z.union([z.object({
  operation: z.enum(['reserve', 'release']),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  reservationId: z.string().uuid(),
}), z.object({
  operation: z.literal('complete').optional(),
  reservationId: z.string().uuid().optional(),
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  createdEntityId: z.string().uuid(),
  createdEntityType: z.string().trim().min(1).max(100),
})])

export async function PATCH(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const resolved = await resolveActionAndProposal(new URL(req.url), ctx)
    if (isErrorResponse(resolved)) return resolved

    const { action, proposal } = resolved
    const translate = await resolveErrorTranslate()

    let body: Record<string, unknown>
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: translate('inbox_ops.errors.invalidJsonBody', 'Invalid JSON body') }, { status: 400 })
    }

    const parsed = requestSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: `Invalid body: ${formatZodErrors(parsed.error)}` }, { status: 400 })
    }

    const guard = await guardInboxMutation(req, ctx, 'inbox_proposal_action', action.id)
    if (!guard.ok) return guard.response
    const em = ctx.em.fork()
    const input = parsed.data
    const eventId = 'inbox_ops.action.executed'
    const where = { id: action.id, proposalId: proposal.id, ...ctx.scope, deletedAt: null }
    const conflict = () => NextResponse.json({ error: translate('inbox_ops.errors.actionAlreadyProcessed', 'Action already processed') }, { status: 409 })
    const claimed = await em.transactional(async (transaction) => {
      if (!await lockActiveProposal(transaction, proposal.id, ctx.scope)) return conflict()
      const current = await findOneWithDecryption(transaction, InboxProposalAction, where,
        { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE }, ctx.scope)
      if (!current) return conflict()
      const external = reservationSchema.safeParse(current.metadata?.externalReservation)
      const owner = external.success && external.data.id === input.reservationId && external.data.userId === ctx.userId
      const versionMatches = !input.expectedUpdatedAt || current.updatedAt.getTime() === Date.parse(input.expectedUpdatedAt)
      const metadata = { ...current.metadata }
      delete metadata.externalReservation
      const editable = ACTION_EXECUTABLE_STATUSES.includes(current.status) && !current.createdEntityId
      const reserved = current.status === 'processing' && owner

      if (!('createdEntityId' in input)) {
        if (!linkedTypes[current.actionType] || !versionMatches) return conflict()
        const response = (status: string, resumed: boolean) => NextResponse.json({
          ok: true, resumed, action: { id: current.id, status, updatedAt: current.updatedAt },
        })
        if (input.operation === 'release') {
          if (!reserved || !external.success) return conflict()
          await transaction.nativeUpdate(InboxProposalAction, { ...where, status: 'processing' }, {
            status: external.data.status, metadata,
          })
          return response(external.data.status, false)
        }
        if (!editable && !reserved) return conflict()
        await ensureUserCanExecuteAction(current, ctx)
        if (reserved) return response('processing', true)
        const errors = await findWithDecryption(transaction, InboxDiscrepancy, {
          ...ctx.scope, proposalId: proposal.id, actionId: action.id, severity: 'error', resolved: false, deletedAt: null,
        }, undefined, ctx.scope)
        const reason = getActionBlockReason(current, errors, translate)
        if (reason) return NextResponse.json({ error: reason }, { status: 422 })
        const updated = await transaction.nativeUpdate(InboxProposalAction, {
          ...where, status: { $in: ACTION_EXECUTABLE_STATUSES },
        }, {
          status: 'processing',
          metadata: {
            ...metadata,
            externalReservation: { id: input.reservationId, userId: ctx.userId, status: current.status, reservedAt: new Date().toISOString() },
          },
        })
        return updated ? response('processing', false) : conflict()
      }

      const { createdEntityId, createdEntityType } = input
      await ensureUserCanExecuteAction(current, ctx)
      if (linkedTypes[current.actionType] !== createdEntityType) return conflict()
      const linkedEntity = tryResolve<EntityClass<LinkedEntity>>(ctx.container, linkedEntities[createdEntityType])
      if (!linkedEntity) return NextResponse.json({ error: translate('inbox_ops.errors.linkedEntityUnavailable', 'Linked entity unavailable') }, { status: 503 })
      const linked = await findOneWithDecryption(transaction, linkedEntity, {
        ...ctx.scope, id: createdEntityId, deletedAt: null,
      }, { fields: ['id'] }, ctx.scope)
      if (!linked) return NextResponse.json({ error: translate('inbox_ops.errors.linkedEntityNotFound', 'Linked entity not found') }, { status: 404 })
      const blockers = await findWithDecryption(transaction, InboxDiscrepancy, {
        ...ctx.scope, proposalId: proposal.id, actionId: action.id, severity: 'error', resolved: false, deletedAt: null,
      }, undefined, ctx.scope)
      const block = getActionBlockReason(current, blockers, translate)
      if (block) return NextResponse.json({ error: block }, { status: 422 })
      if (current.status === 'executed' && current.createdEntityId === createdEntityId && current.createdEntityType === createdEntityType) {
        return { completed: current, reconcile: current.executionError === RETRY_RECONCILIATION }
      }
      if (!versionMatches || (input.reservationId ? !reserved : !editable)) return conflict()
      const executedAt = new Date()
      const result = {
        status: 'executed' as const, executedAt, executedByUserId: ctx.userId, createdEntityId, createdEntityType,
        executionError: RETRY_RECONCILIATION, updatedAt: executedAt, metadata,
      }
      const updated = await transaction.nativeUpdate(InboxProposalAction,
        { ...where, status: { $in: reserved ? ['processing'] : ACTION_EXECUTABLE_STATUSES } }, result)
      if (!updated) return conflict()
      const actionLogService = tryResolve<ActionLogService>(ctx.container, 'actionLogService')
      await actionLogService?.log({
        ...ctx.scope,
        actorUserId: ctx.userId,
        commandId: eventId,
        resourceKind: `inbox_ops.${current.actionType}`,
        resourceId: current.id,
        commandPayload: { proposalId: proposal.id, actionType: current.actionType, createdEntityId, createdEntityType },
      }, transaction)
      return { completed: { ...current, ...result }, reconcile: true }
    })
    if (claimed instanceof Response) {
      if (claimed.ok) await guard.runAfterSuccess()
      return claimed
    }
    const { completed, reconcile } = claimed
    const { createdEntityId, createdEntityType, executedAt } = completed
    if (reconcile) {
      await reconcileCompletedAction(completed, ctx)
      // Only one matching receipt can finish this step and publish the event.
      const finished = await em.nativeUpdate(InboxProposalAction, {
        ...where, status: 'executed', createdEntityId, createdEntityType, executionError: RETRY_RECONCILIATION,
      }, { executionError: null })
      try {
        if (finished) await ctx.eventBus?.emit(eventId, {
          actionId: action.id,
          proposalId: proposal.id,
          actionType: completed.actionType,
          createdEntityId,
          createdEntityType,
          executedByUserId: completed.executedByUserId,
          ...ctx.scope,
        }, { ...organizationEventScope(ctx), persistent: true })
      } catch (error) {
        logger.warn('Failed to publish completed action event', { err: error, actionId: action.id })
        reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.action_executed_emit_failed' })
      }
    }

    await guard.runAfterSuccess()
    const freshProposal = await findOneWithDecryption(
      em,
      InboxProposal,
      { id: proposal.id, ...ctx.scope, deletedAt: null },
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
    if (err instanceof ExecutionError) return NextResponse.json({ error: err.message }, { status: err.statusCode })
    return handleRouteError(err, 'complete action')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Complete action externally',
  methods: {
    PATCH: {
      summary: 'Reserve, release or link a reviewed action to an externally-created entity',
      description: 'Linked forms reserve before creation. Release only after a definite refusal. Repeat a matching receipt to finish outstanding reconciliation.',
      responses: [
        { status: 200, description: 'Action marked as completed' },
        { status: 400, description: 'Invalid body' },
        { status: 404, description: 'Action not found' },
        { status: 403, description: 'Target action permission required' },
        { status: 409, description: 'Action already processed, reserved or stale' },
        { status: 422, description: 'Resolve blocking review errors' },
      ],
    },
  },
}
