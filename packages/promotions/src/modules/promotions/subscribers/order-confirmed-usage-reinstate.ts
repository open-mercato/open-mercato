import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildScopedContainerFromResolve, type ScopedResolveContainer } from '@open-mercato/shared/lib/di/scopedContainer'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CodeUsage, PromotionUsage } from '../data/entities'
import type { PromotionCodeService, PromotionsCodeScope } from '../lib/code-service'
import { createPostCommitEffects } from '../lib/post-commit-effects'
import type { PromotionUsageService } from '../lib/promotion-usage-service'
import {
  createUsageReinstateBlockedNotification,
  type UsageReinstateBlockedOutcome,
} from '../lib/usageAccountingNotifications'

const logger = createLogger('promotions').child({ component: 'order-usage-reinstate' })

/**
 * SPEC-055 §Order Lifecycle Usage Subscribers (Release 5 PR1c). Reinstates an order's reverted
 * promotion and code usage once the order is live again. `sales.order.revived` fires for every exit
 * from a cancelled status and for the undo of a delete that restores a live order;
 * `sales.order.confirmed` fires too when that status is `confirmed`. Both run
 * `handleOrderUsageReinstate`, which acts on the order's current row, so an order that delivers
 * both events is handled once.
 */
export const metadata = {
  event: 'sales.order.confirmed',
  persistent: true,
  id: 'promotions:order-confirmed-usage-reinstate',
}

export type OrderUsageReinstateEventId = 'sales.order.confirmed' | 'sales.order.revived'

type ResolverContainer = {
  resolve: <T = unknown>(name: string) => T
}

export type OrderUsageReinstateContext = ResolverContainer & {
  hasRegistration?: (name: string) => boolean
  container?: ScopedResolveContainer
  tenantId?: string | null
  organizationId?: string | null
}

const LIFECYCLE_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'
const ORDER_STATUS_SQL = 'select status from sales_orders where id = ? and tenant_id = ? and organization_id = ? limit 1'
const REFUSAL_SUPERSEDED_CODE = 'promotions.order_usage_refusal_superseded'

type RefusalSupersededReason = 'order_not_live' | 'usage_backed'

class RefusalSupersededError extends Error {
  readonly code = REFUSAL_SUPERSEDED_CODE

  constructor(readonly reason: RefusalSupersededReason) {
    super(`[internal] promotions order usage refusal superseded (${reason})`)
    this.name = 'RefusalSupersededError'
  }
}

function isRefusalSupersededError(error: unknown): error is { reason?: RefusalSupersededReason } {
  return Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === REFUSAL_SUPERSEDED_CODE
}

type ReinstateOutcome = { kind: 'done' } | { kind: 'blocked' }

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function readTrustedString(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function lifecycleLockKey(orderId: string): string {
  return `promotions_usage_lifecycle:${orderId}`
}

type OrderStatusRow = { exists: boolean; status: string | null }

function isLiveOrderRow(order: OrderStatusRow): boolean {
  return order.exists && order.status !== null && !isCancelledOrderStatus(order.status)
}

async function readOrderStatus(em: EntityManager, orderId: string, scope: PromotionsCodeScope): Promise<OrderStatusRow> {
  const rows = await em.execute(ORDER_STATUS_SQL, [orderId, scope.tenantId, scope.organizationId])
  if (!Array.isArray(rows) || rows.length === 0) return { exists: false, status: null }
  const status = toRecord(rows[0]).status
  return { exists: true, status: typeof status === 'string' ? status : null }
}

async function hasRevertedUsage(em: EntityManager, orderId: string, scope: PromotionsCodeScope): Promise<boolean> {
  const where = { orderId, tenantId: scope.tenantId, organizationId: scope.organizationId, revertedAt: { $ne: null } }
  if (await findOneWithDecryption(em, PromotionUsage, where, undefined, scope)) return true
  return Boolean(await findOneWithDecryption(em, CodeUsage, where, undefined, scope))
}

/**
 * The pre-check before the advisory lock. It asks whether the order has any usage row, reverted or
 * not: a revert still in flight under the lock has not committed `reverted_at` yet, so a check for
 * reverted rows would skip a revival that must wait for that revert and then reinstate.
 */
async function hasAnyUsage(em: EntityManager, orderId: string, scope: PromotionsCodeScope): Promise<boolean> {
  const where = { orderId, tenantId: scope.tenantId, organizationId: scope.organizationId }
  if (await findOneWithDecryption(em, PromotionUsage, where, undefined, scope)) return true
  return Boolean(await findOneWithDecryption(em, CodeUsage, where, undefined, scope))
}

function reportFailure(error: unknown, code: string, attributes: Record<string, string>): void {
  getTelemetryRuntime()?.reportError(error, { module: 'promotions', code, attributes })
}

async function resolveCancelledStatusEntryId(em: EntityManager, scope: PromotionsCodeScope): Promise<string | null> {
  const row = await em
    .getKysely<{
      dictionaries: { id: string; tenant_id: string; organization_id: string; key: string; deleted_at: Date | null }
      dictionary_entries: { id: string; dictionary_id: string; tenant_id: string; organization_id: string; normalized_value: string }
    }>()
    .selectFrom('dictionary_entries')
    .innerJoin('dictionaries', 'dictionaries.id', 'dictionary_entries.dictionary_id')
    .select(['dictionary_entries.id as id'])
    .where('dictionaries.tenant_id', '=', scope.tenantId)
    .where('dictionaries.organization_id', '=', scope.organizationId)
    .where('dictionaries.key', '=', 'sales.order_status')
    .where('dictionaries.deleted_at', 'is', null)
    .where('dictionary_entries.tenant_id', '=', scope.tenantId)
    .where('dictionary_entries.organization_id', '=', scope.organizationId)
    .where('dictionary_entries.normalized_value', 'in', ['canceled', 'cancelled'])
    .orderBy('dictionary_entries.id')
    .executeTakeFirst()
  return row?.id ?? null
}

/**
 * The fence `sales.orders.update` runs inside its own transaction, after it locked the order row and
 * before its cancel guards: it takes the lifecycle lock there and requires that the order is still
 * live and that some usage of the order is still reverted. Otherwise the refusal was superseded (the
 * order is gone or cancelled, or a concurrent reinstate backed the usage). A move between two live
 * statuses does not supersede it: the order still carries a discount no usage backs.
 */
async function assertRefusalStillWarranted(salesTx: EntityManager, orderId: string, scope: PromotionsCodeScope): Promise<void> {
  await salesTx.execute(LIFECYCLE_LOCK_SQL, [lifecycleLockKey(orderId)])
  const order = await readOrderStatus(salesTx, orderId, scope)
  if (!isLiveOrderRow(order)) throw new RefusalSupersededError('order_not_live')
  if (!(await hasRevertedUsage(salesTx, orderId, scope))) throw new RefusalSupersededError('usage_backed')
}

async function reinstateUnderLock(
  container: ResolverContainer,
  em: EntityManager,
  orderId: string,
  scope: PromotionsCodeScope,
  eventId: OrderUsageReinstateEventId,
): Promise<ReinstateOutcome> {
  const postCommit = createPostCommitEffects()
  const outcome = await em.transactional(async (tx): Promise<ReinstateOutcome> => {
    await tx.execute(LIFECYCLE_LOCK_SQL, [lifecycleLockKey(orderId)])
    const order = await readOrderStatus(tx, orderId, scope)
    if (!isLiveOrderRow(order)) {
      logger.debug('[internal] promotions order usage reinstate skipped an order that is not live', {
        eventId,
        orderId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        orderExists: order.exists,
        currentStatus: order.status,
      })
      return { kind: 'done' }
    }
    const usageService = container.resolve<PromotionUsageService>('promotionUsageService')
    const usage = await usageService.reinstateUsage(tx, { orderId }, scope, { postCommit: postCommit.effects })
    const codeService = container.resolve<PromotionCodeService>('promotionCodeService')
    const codes = await codeService.reinstateCodeUse(tx, { orderId }, scope, { postCommit: postCommit.effects })
    return usage.blockedCount > 0 || codes.blockedCount > 0 ? { kind: 'blocked' } : { kind: 'done' }
  })
  await postCommit.flush()
  return outcome
}

async function notifyRefusal(
  container: ResolverContainer,
  orderId: string,
  scope: PromotionsCodeScope,
  outcome: UsageReinstateBlockedOutcome,
): Promise<unknown> {
  try {
    await createUsageReinstateBlockedNotification(container, { ...scope, orderId, outcome })
    return null
  } catch (error) {
    logger.error('[internal] promotions order usage reinstate could not notify staff', { err: error, orderId, outcome, ...scope })
    reportFailure(error, 'promotions.order_usage_reinstate_notification_failed', { orderId, outcome, ...scope })
    return error
  }
}

/**
 * SPEC-055 "Refusal policy" (D-R5-PR1, plan RL-16): a revived order whose usage cannot be reinstated
 * is cancelled again by a system actor through `sales.orders.update`, fenced by
 * `assertRefusalStillWarranted`. A superseded refusal (the order is gone or no longer live, or its
 * usage is backed) notifies nobody, and neither does a `404` (the order was deleted before the
 * cancel could lock it). Any `409` from the cancel (`assertOrderCanBeCancelled`, the
 * recurring-order guard) means `sales` refuses: the order stays live, staff get the "not cancelled"
 * body, and the event is acknowledged because a retry cannot succeed. Any other error, a missing
 * "canceled" status entry included, notifies the same way and throws. A notification that fails after the cancel committed is reported, never rethrown: a
 * redelivery would find the order cancelled and skip, so it could not notify again.
 */
async function refuseRevival(
  container: ScopedResolveContainer,
  em: EntityManager,
  orderId: string,
  scope: PromotionsCodeScope,
): Promise<void> {
  const attributes = { orderId, ...scope }
  try {
    const statusEntryId = await resolveCancelledStatusEntryId(em, scope)
    if (!statusEntryId) {
      throw new Error('[internal] promotions order usage refusal found no canceled entry in the sales.order_status dictionary')
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { ctx: trustedCtx, auditMetadata } = buildTrustedCommandContext({
      ...scope,
      actorType: 'system',
      reason: `promotions:order-confirmed-usage-reinstate:refuse:${orderId}`,
    })
    await commandBus.execute('sales.orders.update', {
      input: { id: orderId, statusEntryId },
      ctx: {
        ...trustedCtx,
        container: container as unknown as CommandRuntimeContext['container'],
        beforeTransactionalWrite: (salesTx: EntityManager) => assertRefusalStillWarranted(salesTx, orderId, scope),
      },
      metadata: auditMetadata,
    })
  } catch (error) {
    if (isRefusalSupersededError(error)) {
      logger.debug('[internal] promotions order usage refusal superseded before the cancel committed', { ...attributes, reason: error.reason })
      return
    }
    if (isCrudHttpError(error) && error.status === 404) {
      logger.debug('[internal] promotions order usage refusal skipped: the order was deleted before the cancel', attributes)
      return
    }
    const salesRefused = isCrudHttpError(error) && error.status === 409
    logger.error('[internal] promotions order usage refusal could not cancel the order', { err: error, salesRefused, ...attributes })
    reportFailure(error, 'promotions.order_usage_refusal_failed', attributes)
    const notificationError = await notifyRefusal(container, orderId, scope, 'not_cancelled')
    if (!salesRefused) throw error
    if (notificationError) throw notificationError
    return
  }

  await notifyRefusal(container, orderId, scope, 'cancelled')
}

/**
 * Shared by `sales.order.confirmed` and `sales.order.revived`. Scope comes from the trusted ctx pair,
 * or from the payload pair only when the ctx tenant is missing, never mixed. An order without any
 * usage row returns before the advisory lock. Under the lock the order row must exist and be
 * live; then `reinstateUsage` and `reinstateCodeUse` run in one transaction and their events and
 * cache invalidations run after it commits. Any refusal triggers `refuseRevival`.
 */
export async function handleOrderUsageReinstate(
  payload: unknown,
  ctx: OrderUsageReinstateContext,
  options: { eventId?: OrderUsageReinstateEventId } = {},
): Promise<void> {
  const eventId = options.eventId ?? 'sales.order.confirmed'
  const record = toRecord(payload)
  const orderId = readString(record, 'orderId') ?? readString(record, 'id')
  const trustedTenantId = readTrustedString(ctx.tenantId)
  const tenantId = trustedTenantId ?? readString(record, 'tenantId')
  const organizationId = trustedTenantId ? readTrustedString(ctx.organizationId) : readString(record, 'organizationId')

  if (!orderId || !tenantId || !organizationId) {
    logger.debug('[internal] promotions order usage reinstate skipped an incomplete payload', {
      eventId,
      hasOrderId: Boolean(orderId),
      hasTenantId: Boolean(tenantId),
      hasOrganizationId: Boolean(organizationId),
    })
    return
  }

  const scope: PromotionsCodeScope = { tenantId, organizationId }
  const container = ctx.container ?? buildScopedContainerFromResolve(ctx.resolve, ctx.hasRegistration?.bind(ctx))
  let em: EntityManager
  let outcome: ReinstateOutcome
  try {
    em = container.resolve<EntityManager>('em').fork()
    if (!(await hasAnyUsage(em, orderId, scope))) return
    outcome = await reinstateUnderLock(container, em, orderId, scope, eventId)
  } catch (error) {
    logger.error('[internal] promotions order usage reinstate failed', { err: error, eventId, orderId, ...scope })
    reportFailure(error, 'promotions.order_usage_reinstate_failed', { eventId, orderId, ...scope })
    throw error
  }

  if (outcome.kind === 'blocked') await refuseRevival(container, em, orderId, scope)
}

export default async function handle(payload: unknown, ctx: OrderUsageReinstateContext): Promise<void> {
  return handleOrderUsageReinstate(payload, ctx, { eventId: 'sales.order.confirmed' })
}
