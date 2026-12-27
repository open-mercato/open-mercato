import { NextResponse } from 'next/server'
import { LockMode, type EntityClass } from '@mikro-orm/core'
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
import { getActionBlockReason } from '../../../../../../lib/actionEligibility'
import { ExecutionError } from '../../../../../../lib/executionHelpers'
import { ACTION_EXECUTABLE_STATUSES, ensureUserCanExecuteAction, lockActiveProposal, reconcileCompletedAction, RETRY_RECONCILIATION } from '../../../../../../lib/executionEngine'
import { formatZodErrors } from '../../../../../../lib/validation'
import { resolveCache, invalidateCountsCache } from '../../../../../../lib/cache'
import { guardInboxMutation } from '../../../../../mutation'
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

type ScopedEntityRecord = {
  id: string
  tenantId: string
  organizationId: string
  deletedAt?: Date | null
}
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
=======

const linkedEntities: Record<string, { entityType: string; entityToken: string }> = {
  create_order: { entityType: 'sales_order', entityToken: 'SalesOrder' },
  create_quote: { entityType: 'sales_quote', entityToken: 'SalesQuote' },
  create_product: { entityType: 'catalog_product', entityToken: 'CatalogProduct' },
}

>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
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

    let body: Record<string, unknown>
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const parsed = requestSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: `Invalid body: ${formatZodErrors(parsed.error)}` }, { status: 400 })
    }

    const em = ctx.em.fork()
    const input = parsed.data
    const eventId = 'inbox_ops.action.executed'
    const where = { id: action.id, proposalId: proposal.id, ...ctx.scope, deletedAt: null }
    const conflict = () => NextResponse.json({ error: 'Action already processed' }, { status: 409 })
    const claimed = await em.transactional(async (transaction) => {
      if (!await lockActiveProposal(transaction, proposal.id, ctx.scope)) return conflict()
      const current = await findOneWithDecryption(transaction, InboxProposalAction, where,
        { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE }, ctx.scope)
      if (!current) return conflict()
      const linked = linkedEntities[current.actionType]
      const external = reservationSchema.safeParse(current.metadata?.externalReservation)
      const owner = external.success && external.data.id === input.reservationId && external.data.userId === ctx.userId
      const versionMatches = !input.expectedUpdatedAt || current.updatedAt.getTime() === Date.parse(input.expectedUpdatedAt)
      const metadata = { ...current.metadata }
      delete metadata.externalReservation
      const editable = ACTION_EXECUTABLE_STATUSES.includes(current.status) && !current.createdEntityId
      const reserved = current.status === 'processing' && owner
      const checkBlockReason = async () => {
        const errors = await findWithDecryption(transaction, InboxDiscrepancy, {
          ...ctx.scope, proposalId: proposal.id, actionId: action.id, severity: 'error', resolved: false, deletedAt: null,
        }, undefined, ctx.scope)
        return getActionBlockReason(current, errors, translate)
      }

      if (!('createdEntityId' in input)) {
        if (!linked || !versionMatches) return conflict()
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
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
        const errors = await findWithDecryption(transaction, InboxDiscrepancy, {
          ...ctx.scope, proposalId: proposal.id, actionId: action.id, severity: 'error', resolved: false, deletedAt: null,
        }, undefined, ctx.scope)
        const reason = getActionBlockReason(current, errors)
=======
        const reason = await checkBlockReason()
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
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
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
=======
      await ensureUserCanExecuteAction(current, ctx)
      if (!linked) return conflict()
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
      if (current.status === 'executed' && current.createdEntityId === createdEntityId && current.createdEntityType === createdEntityType) {
        return { completed: current, reconcile: current.executionError === RETRY_RECONCILIATION }
      }
      if (!versionMatches || (input.reservationId ? !reserved : !editable)) return conflict()
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
      if (reserved && linkedTypes[current.actionType] !== createdEntityType) return conflict()
=======
      if (linked.entityType !== createdEntityType) {
        return NextResponse.json(
          { error: `Invalid createdEntityType for ${current.actionType}: expected ${linked.entityType}` },
          { status: 400 },
        )
      }
      const reason = await checkBlockReason()
      if (reason) return NextResponse.json({ error: reason }, { status: 422 })
      const linkedEntityClass = tryResolve<EntityClass<ScopedEntityRecord>>(ctx.container, linked.entityToken)
      if (!linkedEntityClass) {
        return NextResponse.json(
          { error: translate('inbox_ops.errors.linkedEntityUnavailable', 'Linked entity unavailable') },
          { status: 503 },
        )
      }
      const linkedRecord = await findOneWithDecryption(
        transaction,
        linkedEntityClass,
        { id: createdEntityId, ...ctx.scope, deletedAt: null },
        { fields: ['id'] },
        ctx.scope,
      )
      if (!linkedRecord) {
        return NextResponse.json(
          { error: translate('inbox_ops.errors.linkedEntityNotFound', 'Linked entity not found') },
          { status: 404 },
        )
      }
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route.ts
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
    if (claimed instanceof Response) return claimed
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
        { status: 400, description: 'Invalid body or mismatched createdEntityType' },
        { status: 403, description: 'Target action permission required' },
        { status: 404, description: 'Action or linked entity not found' },
        { status: 409, description: 'Action already processed, reserved or stale' },
        { status: 422, description: 'Resolve blocking review errors' },
        { status: 503, description: 'Linked entity module unavailable' },
      ],
    },
  },
}
