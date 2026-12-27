import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode, type EntityClass } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import type { EventBus } from '@open-mercato/events/types'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { InboxActionExecutionContext } from '@open-mercato/shared/modules/inbox-actions'
import { InboxEmail, InboxProposal, InboxProposalAction, InboxDiscrepancy } from '../data/entities'
import type { InboxActionStatus, InboxActionType, InboxProposalStatus } from '../data/entities'
import { getActionBlockReason } from './actionEligibility'
import { REQUIRED_FEATURES_MAP } from './constants'
import { formatZodErrors } from './validation'
import { normalizeContactTypeFields } from './contactValidation'
import {
  clearLatestCommandLogEntry,
  ExecutionError,
  executeCommand,
  readLatestCommandLogEntry,
  resolveProductDiscrepanciesInProposal,
  resolveEntityClass,
} from './executionHelpers'

const logger = createLogger('inbox_ops').child({ component: 'execution-engine' })

interface CommonEntityFields {
  tenantId?: string
  organizationId?: string
  deletedAt?: Date | null
  createdAt?: Date
}

export interface CrossModuleEntities {
  CustomerEntity: EntityClass<CommonEntityFields & { id: string; kind: string; displayName: string; primaryEmail?: string | null }>
  SalesOrder: EntityClass<CommonEntityFields & { id: string; orderNumber: string; currencyCode: string; comments?: string | null; customerReference?: string | null }>
  SalesOrderLine?: EntityClass<CommonEntityFields & { id: string; name?: string | null; order: unknown }>
  SalesShipment: EntityClass<CommonEntityFields & { id: string; order: unknown; shipmentNumber?: string | null; trackingNumbers?: string[] | null }>
  SalesChannel: EntityClass<CommonEntityFields & { id: string; name: string; metadata?: Record<string, unknown> | null }>
  Dictionary: EntityClass<CommonEntityFields & { id: string; key: string }>
  DictionaryEntry: EntityClass<CommonEntityFields & { id: string; label: string; value: string; normalizedValue?: string | null; dictionary: unknown }>
}

interface ExecutionContext {
  em: EntityManager
  userId: string
  tenantId: string
  organizationId: string
  eventBus?: EventBus | null
  container: AwilixContainer
  auth?: AuthContext
  entities?: CrossModuleEntities
}

interface ExecutionResult {
  success: boolean
  createdEntityId?: string | null
  createdEntityType?: string | null
  operationLogEntry?: {
    id?: string | null
    undoToken?: string | null
    commandId?: string | null
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    createdAt?: Date | string | null
  } | null
  error?: string
  warning?: string
  skipped?: boolean
  statusCode?: number
}

interface TypeExecutionResult {
  createdEntityId?: string | null
  createdEntityType?: string | null
  matchedEntityId?: string | null
  matchedEntityType?: string | null
  operationLogEntry?: ExecutionResult['operationLogEntry']
}

const RECONCILING = 'Finalizing the committed action.'
export const RETRY_RECONCILIATION = 'Action committed. Retry to finish reconciliation.'
const SALES_CLAIM_TIMEOUT_MS = 15 * 60_000

export const ACTION_EXECUTABLE_STATUSES: InboxActionStatus[] = ['pending', 'failed']

export async function lockActiveProposal(
  transaction: EntityManager,
  proposalId: string,
  scope: { tenantId: string; organizationId: string },
) {
  return findOneWithDecryption(
    transaction, InboxProposal, { id: proposalId, ...scope, isActive: true, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
  )
}

export async function executeAction(
  action: InboxProposalAction,
  ctx: ExecutionContext,
): Promise<ExecutionResult> {
  const em = ctx.em.fork()

  let checkedFeatures: string[]
  try {
    checkedFeatures = await ensureUserCanExecuteAction(action, ctx)
  } catch (err) {
    return toPermissionFailure(err)
  }

  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  const claimedFromStatus = await em.transactional(async (transaction) => {
    if (!await lockActiveProposal(transaction, action.proposalId, scope)) return null
    return claimActionForExecution(transaction, action, ctx)
  })
  if (!claimedFromStatus) {
    return { success: false, error: 'Action already processed', statusCode: 409 }
  }

  const freshAction = await findOneWithDecryption(
    em,
    InboxProposalAction,
    {
      id: action.id,
      proposalId: action.proposalId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      status: 'processing',
      deletedAt: null,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )
  if (!freshAction) {
    return { success: false, error: 'Action not found', statusCode: 404 }
  }

  if (!haveSameFeatures(checkedFeatures, getRequiredFeaturesForAction(freshAction))) {
    try {
      await ensureUserCanExecuteAction(freshAction, ctx)
    } catch (err) {
      await releaseClaim(em, action, claimedFromStatus, ctx)
      return toPermissionFailure(err)
    }
  }

  let result: TypeExecutionResult
  try {
    if (freshAction.createdEntityId && freshAction.createdEntityType) {
      // A retry after a committed action only finishes its outstanding bookkeeping.
      result = { createdEntityId: freshAction.createdEntityId, createdEntityType: freshAction.createdEntityType }
    } else {
      const errors = await findWithDecryption(
        em, InboxDiscrepancy,
        { ...scope, proposalId: action.proposalId, actionId: action.id, severity: 'error', resolved: false, deletedAt: null },
        undefined, scope,
      )
      const blocked = getActionBlockReason(freshAction, errors)
      if (blocked) {
        await releaseClaim(em, action, claimedFromStatus, ctx)
        return { success: false, skipped: true, error: blocked, statusCode: 422 }
      }
      result = await executeByType(freshAction, ctx)
    }
  } catch (err) {
    const statusCode = err instanceof ExecutionError ? err.statusCode : 500
    const message = err instanceof ExecutionError && statusCode < 500 ? err.message : 'Action execution failed'
    if (statusCode >= 500) getTelemetryRuntime()?.reportError(err, { module: 'inbox_ops', code: 'inbox_ops.execution_failed' })

    freshAction.status = 'failed'
    freshAction.executionError = message
    freshAction.executedAt = new Date()
    freshAction.executedByUserId = ctx.userId
    await em.flush()

    await recalculateProposalStatus(em, freshAction.proposalId, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })

    if (ctx.eventBus) {
      await ctx.eventBus.emit('inbox_ops.action.failed', {
        actionId: freshAction.id,
        proposalId: freshAction.proposalId,
        actionType: freshAction.actionType,
        error: freshAction.executionError,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      }, organizationEventScope(ctx))
    }

    return { success: false, error: freshAction.executionError || 'Unknown error', statusCode }
  }

  freshAction.status = 'executed'
  freshAction.executedAt = freshAction.createdEntityId ? freshAction.executedAt ?? new Date() : new Date()
  freshAction.executedByUserId = ctx.userId
  freshAction.createdEntityId = result.createdEntityId ?? null
  freshAction.createdEntityType = result.createdEntityType ?? null
  if (result.matchedEntityId !== undefined) freshAction.matchedEntityId = result.matchedEntityId
  if (result.matchedEntityType !== undefined) freshAction.matchedEntityType = result.matchedEntityType
  freshAction.executionError = RECONCILING
  await em.flush()

  let reconciled = false
  try {
    await reconcileCompletedAction(freshAction, ctx)
    reconciled = true
    await ctx.eventBus?.emit('inbox_ops.action.executed', {
      actionId: freshAction.id,
      proposalId: freshAction.proposalId,
      actionType: freshAction.actionType,
      createdEntityId: freshAction.createdEntityId,
      createdEntityType: freshAction.createdEntityType,
      executedByUserId: ctx.userId,
      ...scope,
    }, organizationEventScope(ctx))
    freshAction.executionError = null
    await em.flush()
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'inbox_ops', code: 'inbox_ops.action_reconciliation_failed' })
    freshAction.executionError = RETRY_RECONCILIATION
    await em.flush()
    return reconciled
      ? { success: true, ...result, warning: RETRY_RECONCILIATION, statusCode: 200 }
      : { success: false, ...result, error: RETRY_RECONCILIATION, statusCode: 503 }
  }
  return { success: true, ...result, statusCode: 200 }
}

export async function reconcileCompletedAction(action: InboxProposalAction, ctx: ExecutionContext) {
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  // The execution has already committed. Reload dependent actions in a fresh identity map.
  const em = ctx.em.fork()
  await em.transactional(async (transaction) => {
    if (!await lockActiveProposal(transaction, action.proposalId, scope)) {
      throw new ExecutionError('The proposal is no longer active', 409)
    }
    if (action.actionType === 'create_product' && action.createdEntityId) {
      await resolveProductDiscrepanciesInProposal(
        transaction, action.proposalId, String(action.payload.title ?? ''), action.createdEntityId,
        scope, ctx.container, typeof action.payload.sku === 'string' ? action.payload.sku : undefined,
      )
    }
    if (action.actionType === 'create_contact' || action.actionType === 'link_contact') {
      const email = action.payload.email ?? action.payload.emailAddress ?? action.payload.contactEmail
      const Customer = resolveEntityClass(ctx, 'CustomerEntity')
      if (typeof email === 'string' && !Customer) return
      if (typeof email === 'string' && Customer) {
        const id = action.createdEntityId ?? action.matchedEntityId
        const contact = id && await findOneWithDecryption(
          transaction, Customer, { id, ...scope, deletedAt: null }, { refresh: true }, scope,
        )
        if (!contact || contact.primaryEmail?.trim().toLowerCase() !== email.trim().toLowerCase()) return
        await resolveActionDiscrepancies(transaction, action.id, scope)
        await resolveUnknownContactDiscrepanciesInProposal(transaction, action.proposalId, email, scope)
        const orders = await findWithDecryption(
          transaction, InboxProposalAction, {
            ...scope, proposalId: action.proposalId, deletedAt: null, status: { $in: ACTION_EXECUTABLE_STATUSES },
            actionType: { $in: ['create_order', 'create_quote'] },
          }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
        )
        const changed: InboxProposalAction[] = []
        for (const order of orders) {
          const buyer = order.payload.customerEmail
          if (order.payload.customerEntityId || typeof buyer !== 'string' || buyer.trim().toLowerCase() !== email.trim().toLowerCase()) continue
          order.payload = { ...order.payload, customerEntityId: contact.id }
          changed.push(order)
        }
        const { revalidateDependencies } = await import('./revalidateOrder')
        await revalidateDependencies(transaction, changed, scope, ctx.container)
        return
      }
    }
    await resolveActionDiscrepancies(transaction, action.id, scope)
  })
  await recalculateProposalStatus(em, action.proposalId, scope, ctx.userId)
}

export async function rejectAction(
  action: InboxProposalAction,
  ctx: ExecutionContext,
): Promise<void> {
  await tryRejectAction(action, ctx)
}

export async function tryRejectAction(
  action: InboxProposalAction,
  ctx: ExecutionContext,
): Promise<boolean> {
  const em = ctx.em.fork()
  const rejectedAt = new Date()
  const claimed = await em.nativeUpdate(
    InboxProposalAction,
    {
      id: action.id,
      proposalId: action.proposalId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      status: { $in: ACTION_EXECUTABLE_STATUSES },
      deletedAt: null,
    },
    {
      status: 'rejected',
      executedAt: rejectedAt,
      executedByUserId: ctx.userId,
    },
  )
  if (claimed === 0) return false

  const freshAction = await findOneWithDecryption(
    em,
    InboxProposalAction,
    { id: action.id, tenantId: ctx.tenantId, organizationId: ctx.organizationId, deletedAt: null },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )
  if (!freshAction) return true

  const encScope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  await resolveActionDiscrepancies(em, freshAction.id, encScope)
  await recalculateProposalStatus(em, freshAction.proposalId, encScope, ctx.userId)

  if (ctx.eventBus) {
    await ctx.eventBus.emit('inbox_ops.action.rejected', {
      actionId: freshAction.id,
      proposalId: freshAction.proposalId,
      actionType: freshAction.actionType,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    }, organizationEventScope(ctx))
  }
  return true
}

export async function tryRejectProposal(
  proposalId: string,
  ctx: ExecutionContext,
): Promise<boolean> {
  const em = ctx.em.fork()
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  const rejected = await em.transactional(async (transaction) => {
    if (!await lockActiveProposal(transaction, proposalId, scope)) return false
    const processing = await findWithDecryption(
      transaction, InboxProposalAction,
      { ...scope, proposalId, status: 'processing', deletedAt: null }, { limit: 1 }, scope,
    )
    if (processing.length) return false
    await transaction.nativeUpdate(
      InboxProposalAction,
      { proposalId, ...scope, status: { $in: ACTION_EXECUTABLE_STATUSES }, deletedAt: null },
      { status: 'rejected', executedAt: new Date(), executedByUserId: ctx.userId },
    )
    await transaction.nativeUpdate(
      InboxDiscrepancy,
      { proposalId, ...scope, resolved: false, deletedAt: null },
      { resolved: true },
    )
    return true
  })
  if (!rejected) return false

  await recalculateProposalStatus(em, proposalId, { tenantId: ctx.tenantId, organizationId: ctx.organizationId }, ctx.userId, true)

  if (ctx.eventBus) {
    await ctx.eventBus.emit('inbox_ops.proposal.rejected', {
      proposalId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    }, organizationEventScope(ctx))
  }
  return true
}

export async function rejectProposal(proposalId: string, ctx: ExecutionContext): Promise<void> {
  await tryRejectProposal(proposalId, ctx)
}

export async function acceptAllActions(
  proposalId: string,
  ctx: ExecutionContext,
): Promise<{ results: ExecutionResult[]; stoppedOnFailure: boolean; skipped: Array<{ actionId: string; error: string }>; untouched: number }> {
  const em = ctx.em.fork()
  const actions = await findWithDecryption(
    em,
    InboxProposalAction,
    {
      proposalId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      status: 'pending',
      deletedAt: null,
    },
    { orderBy: { sortOrder: 'ASC' } },
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  const skipped: Array<{ actionId: string; error: string }> = []
  const results: ExecutionResult[] = []
  let stoppedOnFailure = false

  for (const action of actions) {
    const result = await executeAction(action, ctx)
    if (result.skipped) {
      skipped.push({ actionId: action.id, error: result.error ?? 'Action blocked' })
      continue
    }
    results.push(result)

    if (!result.success) {
      stoppedOnFailure = true
      break
    }
  }

  return { results, stoppedOnFailure, skipped, untouched: actions.length - results.length - skipped.length }
}

/**
 * Normalize common LLM payload issues before action-specific normalization.
 */
function normalizeCommonPayloadFields(
  rawPayload: Record<string, unknown>,
  actionType: string,
): Record<string, unknown> {
  const payload = normalizeContactTypeFields(rawPayload)

  // Normalize link_contact field names (LLM may use various alternatives)
  if (actionType === 'link_contact') {
    if (!payload.emailAddress) {
      const alt = payload.email ?? payload.contactEmail
      if (typeof alt === 'string') payload.emailAddress = alt
    }
    if (!payload.contactId) {
      const alt = payload.id ?? payload.matchedId ?? payload.matchedContactId
      if (typeof alt === 'string') payload.contactId = alt
    }
    if (!payload.contactType) {
      const alt = payload.type ?? payload.kind ?? payload.matchedType ?? payload.matchedContactType
      if (typeof alt === 'string') payload.contactType = alt.toLowerCase()
    }
    if (!payload.contactName) {
      const alt = payload.name ?? payload.displayName
      if (typeof alt === 'string') payload.contactName = alt
    }
  }

  return payload
}

/**
 * Adapt the internal ExecutionContext to the shared InboxActionExecutionContext
 * for use by registered action handlers.
 */
function adaptContext(ctx: ExecutionContext): InboxActionExecutionContext {
  return {
    ...ctx,
    executeCommand: <TInput, TResult>(commandId: string, input: TInput) =>
      executeCommand<TInput, TResult>(ctx, commandId, input),
    resolveEntityClass: <T>(key: string) =>
      resolveEntityClassInternal(ctx, key) as (new (...args: unknown[]) => T) | null,
  }
}

async function executeByType(
  action: InboxProposalAction,
  ctx: ExecutionContext,
): Promise<TypeExecutionResult> {
  // Lazy-load the generated registry to avoid circular imports at module load time
  const { getInboxAction } = await import('@/.mercato/generated/inbox-actions.generated')
  const definition = getInboxAction(action.actionType)
  if (!definition) {
    throw new ExecutionError(`Unknown action type: ${action.actionType}`, 400)
  }

  let payload = { ...(action.payload as Record<string, unknown>) }

  // Common normalization (lowercase enums, field aliases)
  payload = normalizeCommonPayloadFields(payload, action.actionType)

  // Action-specific normalization from the registered handler
  const actionCtx = adaptContext(ctx)
  clearLatestCommandLogEntry(actionCtx)
  if (definition.normalizePayload) {
    payload = await definition.normalizePayload(payload, actionCtx)
  }

  const parsed = definition.payloadSchema.safeParse(payload)
  if (!parsed.success) {
    throw new ExecutionError(
      `Invalid ${action.actionType} payload: ${formatZodErrors(parsed.error)}`,
      400,
    )
  }

  const result = await definition.execute(
    { id: action.id, proposalId: action.proposalId, payload: parsed.data },
    actionCtx,
  )

  return {
    ...result,
    operationLogEntry: readLatestCommandLogEntry(actionCtx),
  }
}

async function resolveUnknownContactDiscrepanciesInProposal(
  em: EntityManager,
  proposalId: string,
  contactEmail: string,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  if (!contactEmail) return

  const discrepancies = await findWithDecryption(
    em,
    InboxDiscrepancy,
    {
      proposalId,
      type: 'unknown_contact',
      resolved: false,
      deletedAt: null,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    undefined,
    scope,
  )

  const normalizedEmail = contactEmail.trim().toLowerCase()
  const matching = discrepancies.filter((d) => {
    const foundValue = (d.foundValue || '').trim().toLowerCase()
    const legacy = foundValue.match(/[<(]([^<>()\s]+@[^<>()\s]+)[>)]$/)
    return (legacy?.[1] ?? foundValue) === normalizedEmail
  })

  for (const d of matching) {
    d.resolved = true
  }

  if (matching.length > 0) {
    await em.flush()
  }
}

export async function ensureUserCanExecuteAction(action: InboxProposalAction, ctx: ExecutionContext): Promise<string[]> {
  const requiredFeatures = getRequiredFeaturesForAction(action)
  if (requiredFeatures.length === 0) {
    const { getInboxAction } = await import('@/.mercato/generated/inbox-actions.generated')
    const registered = getInboxAction(action.actionType)
    if (registered?.requiredFeature) requiredFeatures.push(registered.requiredFeature)
  }
  if (requiredFeatures.length === 0 || requiredFeatures.some((feature) => !feature || feature.trim().length === 0)) {
    throw new ExecutionError(
      `No required feature is mapped for action type "${action.actionType}"; refusing to execute`,
      403,
    )
  }

  const rbacService = ctx.container.resolve('rbacService') as {
    userHasAllFeatures: (
      userId: string,
      features: string[],
      scope: { tenantId: string; organizationId: string },
    ) => Promise<boolean>
  }

  if (!rbacService || typeof rbacService.userHasAllFeatures !== 'function') {
    throw new ExecutionError('Unable to verify permissions for action execution', 503)
  }

  const hasFeature = await rbacService.userHasAllFeatures(
    ctx.userId,
    requiredFeatures,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  if (!hasFeature) {
    throw new ExecutionError(`Insufficient permissions: ${requiredFeatures.join(', ')} required`, 403)
  }

  return requiredFeatures
}

function toPermissionFailure(err: unknown): ExecutionResult {
  const message = err instanceof Error ? err.message : 'Unable to verify permissions'
  if (err instanceof ExecutionError) {
    return { success: false, error: message, statusCode: err.statusCode }
  }
  getTelemetryRuntime()?.reportError(err, {
    module: 'inbox_ops', code: 'inbox_ops.action_permission_check_failed',
  })
  logger.error('Failed to verify permissions for an inbox action', {
    errorType: err instanceof Error ? err.name : typeof err,
  })
  return { success: false, error: message, statusCode: 503 }
}

function haveSameFeatures(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const rightSet = new Set(right)
  return left.every((feature) => rightSet.has(feature))
}

async function claimActionForExecution(
  em: EntityManager,
  action: InboxProposalAction,
  ctx: ExecutionContext,
): Promise<InboxActionStatus | null> {
  const isDocument = action.actionType === 'create_order' || action.actionType === 'create_quote'
  const staleBefore = new Date(Date.now() - SALES_CLAIM_TIMEOUT_MS)
  if (action.status === 'executed' && action.executionError && action.createdEntityId) {
    const claimed = await em.nativeUpdate(InboxProposalAction, {
      id: action.id, proposalId: action.proposalId, tenantId: ctx.tenantId, organizationId: ctx.organizationId,
      deletedAt: null, status: 'executed', executionError: action.executionError, createdEntityId: action.createdEntityId,
      ...(action.executionError === RECONCILING && { updatedAt: { $lt: staleBefore } }),
    }, { status: 'processing', updatedAt: new Date() })
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/lib/executionEngine.ts
    return claimed ? 'executed' : null
  }
  if (action.status === 'processing' && isDocument) {
=======
  } else if (action.status === 'processing') {
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/lib/executionEngine.ts
    // A linked form owns the reservation until it supplies a receipt or releases
    // after a definite refusal. Its draft timestamp is not an execution lease.
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const current = await findOneWithDecryption(
      em, InboxProposalAction,
      { id: action.id, proposalId: action.proposalId, ...scope, status: 'processing', deletedAt: null },
      { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE }, scope,
    )
    if (!current || current.metadata?.externalReservation) return null
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/lib/executionEngine.ts
    const claimed = await em.nativeUpdate(InboxProposalAction, {
      id: action.id, proposalId: action.proposalId, tenantId: ctx.tenantId, organizationId: ctx.organizationId,
=======
    if (!isDocument) {
      await transaction.nativeUpdate(InboxProposalAction, {
        id: action.id, proposalId: action.proposalId, ...scope,
        deletedAt: null, status: 'processing', updatedAt: { $lt: staleBefore },
      }, { status: 'failed', updatedAt: new Date(), executionError: 'Review interrupted execution before retrying' })
      return null
    }
    claimed = await transaction.nativeUpdate(InboxProposalAction, {
      id: action.id, proposalId: action.proposalId, ...scope,
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/lib/executionEngine.ts
      deletedAt: null, status: 'processing', updatedAt: { $lt: staleBefore },
    }, { updatedAt: new Date() })
    return claimed ? 'processing' : null
  }
  const candidateStatuses = ACTION_EXECUTABLE_STATUSES.includes(action.status)
    ? [action.status, ...ACTION_EXECUTABLE_STATUSES.filter((status) => status !== action.status)]
    : ACTION_EXECUTABLE_STATUSES
  for (const candidateStatus of candidateStatuses) {
    const claimed = await em.nativeUpdate(
      InboxProposalAction,
      {
        id: action.id,
        proposalId: action.proposalId,
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/lib/executionEngine.ts
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        status: candidateStatus,
=======
        ...scope,
        status: { $in: ACTION_EXECUTABLE_STATUSES },
        // A JS Date retains the millisecond of a PostgreSQL timestamptz.
        // Match only that version while the status is still claimable.
        ...(action.updatedAt && {
          updatedAt: { $gte: action.updatedAt, $lt: new Date(action.updatedAt.getTime() + 1) },
        }),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/lib/executionEngine.ts
        deletedAt: null,
      },
      { status: 'processing', updatedAt: new Date() },
    )
    if (claimed > 0) return candidateStatus
  }
  return null
}

async function releaseClaim(
  em: EntityManager,
  action: InboxProposalAction,
  claimedFromStatus: InboxActionStatus,
  ctx: ExecutionContext,
): Promise<void> {
  const restoreClaimedStatus = (manager: EntityManager) => manager.nativeUpdate(
    InboxProposalAction,
    {
      id: action.id,
      proposalId: action.proposalId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      status: 'processing',
      deletedAt: null,
    },
    { status: claimedFromStatus },
  )
  try {
    await restoreClaimedStatus(em)
    return
  } catch (error) {
    reportClaimReleaseFailure(error, action.id)
  }
  try {
    await restoreClaimedStatus(ctx.em.fork())
  } catch (error) {
    reportClaimReleaseFailure(error, action.id)
  }
}

function reportClaimReleaseFailure(error: unknown, actionId: string): void {
  getTelemetryRuntime()?.reportError(error, {
    module: 'inbox_ops', code: 'inbox_ops.action_claim_release_failed',
  })
  logger.error('[internal] Failed to release an action claim after a permission check', {
    actionId,
    errorType: error instanceof Error ? error.name : typeof error,
  })
}

function resolveEntityClassInternal(
  ctx: ExecutionContext,
  key: string,
): unknown {
  const fromEntities = (ctx.entities as Record<string, unknown> | undefined)?.[key]
  if (fromEntities) return fromEntities
  try { return ctx.container.resolve(key) } catch { return null }
}

// Re-export splitPersonName for backward compat
export { splitPersonName } from './contactValidation'

async function resolveActionDiscrepancies(
  em: EntityManager,
  actionId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const discrepancies = await findWithDecryption(
    em,
    InboxDiscrepancy,
    { ...scope, actionId, resolved: false, deletedAt: null },
    undefined,
    scope,
  )
  for (const discrepancy of discrepancies) {
    discrepancy.resolved = true
  }
  if (discrepancies.length > 0) {
    await em.flush()
  }
}

export async function recalculateProposalStatus(
  em: EntityManager,
  proposalId: string,
  scope: { tenantId: string; organizationId: string },
  userId?: string,
  dismissEmpty = false,
): Promise<void> {
  const closedEmailId = await em.transactional(async (transaction) => {
    const proposal = await lockActiveProposal(transaction, proposalId, scope)
    if (!proposal) return
    const actions = await findWithDecryption(
      transaction, InboxProposalAction, { ...scope, proposalId, deletedAt: null }, { refresh: true }, scope,
    )
    const statuses = actions.map((action) => action.status)
    const closed = statuses.length
      ? statuses.every((status) => status === 'accepted' || status === 'executed' || status === 'rejected')
      : dismissEmpty || proposal.status === 'rejected'

    let next: InboxProposalStatus = 'partial'
    if (!statuses.length) next = closed ? 'rejected' : 'pending'
    else if (statuses.every((value) => value === 'accepted' || value === 'executed')) next = 'accepted'
    else if (statuses.every((value) => value === 'rejected')) next = 'rejected'
    else if (statuses.every((value) => value === 'pending')) next = 'pending'

    if (proposal.status !== next || closed !== Boolean(proposal.reviewedAt)) {
      proposal.status = next
      proposal.reviewedAt = closed ? proposal.reviewedAt ?? new Date() : null
      proposal.reviewedByUserId = closed ? proposal.reviewedByUserId ?? userId ?? null : null
      await transaction.flush()
    }
    return closed ? proposal.inboxEmailId : undefined
  })
  // Release the proposal row before touching mail: reprocessing locks email first.
  if (closedEmailId) {
    await em.nativeUpdate(InboxEmail, {
      id: closedEmailId, ...scope, status: { $in: ['needs_review', 'processed'] }, deletedAt: null,
    }, { status: 'processed', updatedAt: new Date() })
  }
}

export function getRequiredFeature(actionType: InboxActionType): string {
  return REQUIRED_FEATURES_MAP[actionType]
}

const COMPANY_CONTACT_FEATURE = 'customers.companies.manage'

function getRequiredFeaturesForAction(action: InboxProposalAction): string[] {
  const baseFeature = REQUIRED_FEATURES_MAP[action.actionType]
  const baseFeatures = baseFeature ? [baseFeature] : []
  if (action.actionType !== 'create_contact' && action.actionType !== 'link_contact') return baseFeatures

  const rawPayload = (action.payload as Record<string, unknown> | null) ?? {}
  const normalized = normalizeCommonPayloadFields(rawPayload, action.actionType)
  const type = action.actionType === 'link_contact' ? normalized.contactType : normalized.type
  return type === 'company' ? [COMPANY_CONTACT_FEATURE] : baseFeatures
}
