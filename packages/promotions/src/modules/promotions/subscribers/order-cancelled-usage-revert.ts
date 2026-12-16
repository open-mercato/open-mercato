import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { PromotionCodeService, PromotionsCodeScope } from '../lib/code-service'
import { createPostCommitEffects } from '../lib/post-commit-effects'
import type { PromotionUsageService } from '../lib/promotion-usage-service'

const logger = createLogger('promotions').child({ component: 'order-cancelled-usage-revert' })

/**
 * SPEC-055 §Order Lifecycle Usage Subscribers (Release 5 PR1b). Reverts both halves of an
 * order's promotion use when the order is cancelled: the budget ledger
 * (`PromotionUsageService.revertUsage`) and the code counters
 * (`PromotionCodeService.revertCodeUse`). `promotions` never imports a `sales` entity: it
 * reads `sales_orders (id, tenant_id, organization_id, status)` with raw SQL.
 */
export const metadata = {
  event: 'sales.order.cancelled',
  persistent: true,
  id: 'promotions:order-cancelled-usage-revert',
}

export type OrderUsageLifecycleEventId = 'sales.order.cancelled' | 'sales.order.deleted'

type ResolverContainer = {
  resolve: <T = unknown>(name: string) => T
}

export type OrderUsageSubscriberContext = ResolverContainer & {
  container?: ResolverContainer
  tenantId?: string | null
  organizationId?: string | null
}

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

function resolveContainer(ctx: OrderUsageSubscriberContext): ResolverContainer {
  return ctx.container ?? { resolve: ctx.resolve }
}

function readOrderStatus(rows: unknown): { exists: boolean; status: string | null } {
  if (!Array.isArray(rows) || rows.length === 0) return { exists: false, status: null }
  const status = toRecord(rows[0]).status
  return { exists: true, status: typeof status === 'string' ? status : null }
}

/**
 * Shared by `sales.order.cancelled` and `sales.order.deleted`. The whole check-then-act runs
 * in one transaction under the order's `promotions_usage_lifecycle` advisory lock, so it
 * never interleaves with another lifecycle handler for the same order. The gate reads the
 * order's current row, not the event: a cancel reverts only an order that is cancelled now,
 * a delete only an order whose row is gone, so a stale or redelivered event is harmless.
 */
export async function handleOrderUsageRevert(
  payload: unknown,
  ctx: OrderUsageSubscriberContext,
  options: { eventId?: OrderUsageLifecycleEventId } = {},
): Promise<void> {
  const eventId = options.eventId ?? 'sales.order.cancelled'
  const record = toRecord(payload)
  const orderId = readString(record, 'orderId') ?? readString(record, 'id')
  const trustedTenantId = readTrustedString(ctx.tenantId)
  const tenantId = trustedTenantId ?? readString(record, 'tenantId')
  const organizationId = trustedTenantId
    ? readTrustedString(ctx.organizationId)
    : readString(record, 'organizationId')

  if (!orderId || !tenantId || !organizationId) {
    logger.debug('[internal] promotions order usage revert skipped an incomplete payload', {
      eventId,
      hasOrderId: Boolean(orderId),
      hasTenantId: Boolean(tenantId),
      hasOrganizationId: Boolean(organizationId),
    })
    return
  }

  const scope: PromotionsCodeScope = { tenantId, organizationId }
  const postCommit = createPostCommitEffects()
  const lockKey = `promotions_usage_lifecycle:${orderId}`

  try {
    const container = resolveContainer(ctx)
    const em = container.resolve<EntityManager>('em').fork()
    await em.transactional(async (tx) => {
      await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [lockKey])
      const order = readOrderStatus(
        await tx.execute(
          'select status from sales_orders where id = ? and tenant_id = ? and organization_id = ? limit 1',
          [orderId, tenantId, organizationId],
        ),
      )

      if (eventId === 'sales.order.deleted' ? order.exists : !isCancelledOrderStatus(order.status)) {
        logger.debug('[internal] promotions order usage revert skipped a stale event', {
          eventId,
          orderId,
          tenantId,
          organizationId,
          orderExists: order.exists,
          currentStatus: order.status,
        })
        return
      }

      const usageService = container.resolve<PromotionUsageService>('promotionUsageService')
      await usageService.revertUsage(tx, { orderId }, scope, { postCommit: postCommit.effects })
      const codeService = container.resolve<PromotionCodeService>('promotionCodeService')
      await codeService.revertCodeUse(tx, { orderId }, scope, { postCommit: postCommit.effects })
    })
    await postCommit.flush()
  } catch (error) {
    logger.error('[internal] promotions order usage revert failed', {
      err: error,
      eventId,
      orderId,
      tenantId,
      organizationId,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'promotions',
      code: 'promotions.order_cancelled_usage_revert_failed',
      attributes: { eventId, orderId, tenantId, organizationId },
    })
    throw error
  }
}

export default async function handle(payload: unknown, ctx: OrderUsageSubscriberContext): Promise<void> {
  return handleOrderUsageRevert(payload, ctx, { eventId: 'sales.order.cancelled' })
}
