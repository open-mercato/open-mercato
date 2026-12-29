import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutTransaction } from '../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('checkout').child({ component: 'transaction-expiry' })

export const CHECKOUT_EXPIRY_QUEUE = 'checkout-transaction-expiry'

export const DEFAULT_UNPAID_RESERVATION_EXPIRY_MINUTES = 15
export const DEFAULT_PROCESSING_EXPIRY_MINUTES = 120

export function resolveExpiryTimeoutMs(envValue: string | undefined, defaultMinutes: number): number {
  if (envValue !== undefined && envValue.trim().length > 0) {
    const parsed = Number(envValue)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed * 60 * 1000
    }
  }
  return defaultMinutes * 60 * 1000
}

export type CheckoutExpiryJob = {
  batchSize?: number
  tenantId: string
  organizationId: string
}

export const metadata: WorkerMeta = {
  queue: CHECKOUT_EXPIRY_QUEUE,
  id: 'checkout:transaction-expiry',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  container?: CommandRuntimeContext['container']
}

function buildCommandContext(ctx: HandlerContext, organizationId: string, tenantId: string): CommandRuntimeContext {
  return {
    container: (ctx.container ?? { resolve: ctx.resolve }) as unknown as CommandRuntimeContext['container'],
    auth: null,
    tenantId,
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
}

async function completeCapturedCheckoutTransaction(
  commandBus: CommandBus,
  ctx: HandlerContext,
  transaction: CheckoutTransaction,
): Promise<void> {
  await commandBus.execute('checkout.transaction.updateStatus', {
    input: {
      id: transaction.id,
      status: 'completed',
      paymentStatus: 'captured',
      gatewayTransactionId: transaction.gatewayTransactionId,
      organizationId: transaction.organizationId,
      tenantId: transaction.tenantId,
    },
    ctx: buildCommandContext(ctx, transaction.organizationId, transaction.tenantId),
  })
}

async function expireStaleBatch(params: {
  em: EntityManager
  commandBus: CommandBus
  job: QueuedJob<CheckoutExpiryJob>
  ctx: HandlerContext
  tenantId: string
  organizationId: string
  batchSize: number
  baseFilter: FilterQuery<CheckoutTransaction>
}): Promise<void> {
  const { em, commandBus, job, ctx, tenantId, organizationId, batchSize, baseFilter } = params

  // Keyset pages advance even when every row remains active. An offset
  // would skip rows as successful expiry removes them from the result set.
  let cursor: { createdAt: Date; id: string } | undefined
  while (true) {
    const where: FilterQuery<CheckoutTransaction> = cursor
      ? {
          $and: [
            baseFilter,
            {
              $or: [
                { createdAt: { $gt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { $gt: cursor.id } },
              ],
            },
          ],
        }
      : baseFilter

    const staleTransactions = await findWithDecryption(
      em,
      CheckoutTransaction,
      where,
      { limit: batchSize, orderBy: { createdAt: 'ASC', id: 'ASC' } },
      { tenantId, organizationId },
    )

    for (const transaction of staleTransactions) {
      try {
        let paymentStatus = 'expired'
        if (transaction.gatewayTransactionId) {
          const paymentGatewayService = ctx.resolve<PaymentGatewayService>('paymentGatewayService')
          const scope = { organizationId: transaction.organizationId, tenantId: transaction.tenantId }
          const polledStatus = await paymentGatewayService.getPaymentStatus(transaction.gatewayTransactionId, scope)
          const gatewayTransaction = await paymentGatewayService.findTransaction(transaction.gatewayTransactionId, scope)
          const recordedStatus = gatewayTransaction?.unifiedStatus
          const gatewayStatus = recordedStatus === 'refunded'
            || (recordedStatus === 'partially_refunded' && polledStatus.status !== 'refunded')
            ? recordedStatus
            : polledStatus.status

          if (gatewayStatus === 'captured') {
            await completeCapturedCheckoutTransaction(commandBus, ctx, transaction)
            continue
          }
          if (gatewayStatus === 'partially_captured') {
            logger.warn('Gateway session has captured funds; checkout transaction remains processing', {
              transactionId: transaction.id,
              gatewayTransactionId: transaction.gatewayTransactionId,
            })
            continue
          }

          if (gatewayStatus === 'partially_refunded') {
            // Persist the observed state before attempting compensation. A failed
            // or pending refund must leave the reservation and captured funds visible.
            await commandBus.execute('checkout.transaction.updateStatus', {
              input: {
                id: transaction.id,
                status: 'processing',
                paymentStatus: gatewayStatus,
                organizationId: transaction.organizationId,
                tenantId: transaction.tenantId,
              },
              ctx: buildCommandContext(ctx, transaction.organizationId, transaction.tenantId),
            })
            const refund = await paymentGatewayService.refundPayment(
              transaction.gatewayTransactionId,
              undefined,
              'Checkout transaction expired with remaining captured funds',
              scope,
              `checkout-expiry-refund-${transaction.id}`,
            )
            if (refund.status !== 'refunded') continue
            paymentStatus = 'refunded'
          } else if (gatewayStatus === 'refunded') {
            paymentStatus = 'refunded'
          } else if (!['cancelled', 'failed', 'expired'].includes(gatewayStatus)) {
            const cancellation = await paymentGatewayService.cancelPayment(
              transaction.gatewayTransactionId,
              'Checkout transaction expired',
              scope,
              `checkout-expiry-${job.id}-${transaction.id}`,
            )
            if (cancellation.status === 'captured') {
              await completeCapturedCheckoutTransaction(commandBus, ctx, transaction)
              continue
            }
            if (cancellation.status !== 'cancelled') {
              logger.warn('Gateway session was not confirmed cancelled; checkout transaction remains processing', {
                transactionId: transaction.id,
                gatewayTransactionId: transaction.gatewayTransactionId,
                gatewayStatus: cancellation.status,
              })
              continue
            }
          }
        }

        await commandBus.execute('checkout.transaction.updateStatus', {
          input: {
            id: transaction.id,
            status: 'expired',
            paymentStatus,
            organizationId: transaction.organizationId,
            tenantId: transaction.tenantId,
          },
          ctx: buildCommandContext(ctx, transaction.organizationId, transaction.tenantId),
        })
      } catch (error) {
        logger.error('Failed to expire transaction', { transactionId: transaction.id, err: error })
      }
    }
    if (staleTransactions.length < batchSize) break
    const last = staleTransactions[staleTransactions.length - 1]
    cursor = { createdAt: last.createdAt, id: last.id }
  }
}

export default async function handle(job: QueuedJob<CheckoutExpiryJob>, ctx: HandlerContext): Promise<void> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  const commandBus = ctx.resolve('commandBus') as CommandBus
  const batchSize = job.payload?.batchSize ?? 100
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('[internal] batchSize must be a positive safe integer')
  }

  if (!job.payload?.tenantId || !job.payload?.organizationId) {
    throw new Error('[internal] tenantId and organizationId are required in CheckoutExpiryJob')
  }

  const { tenantId, organizationId } = job.payload
  const now = Date.now()
  const unpaidCutoff = new Date(
    now - resolveExpiryTimeoutMs(process.env.CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES, DEFAULT_UNPAID_RESERVATION_EXPIRY_MINUTES),
  )
  const processingCutoff = new Date(
    now - resolveExpiryTimeoutMs(process.env.CHECKOUT_PROCESSING_EXPIRY_MINUTES, DEFAULT_PROCESSING_EXPIRY_MINUTES),
  )

  // Pass 1: unpaid pending reservations (status='pending', or status='processing'
  // without active gateway payment activity) expire in the shorter window (15m default)
  // so anonymous submissions cannot lock links or exhaust maxCompletions for 2 hours.
  await expireStaleBatch({
    em,
    commandBus,
    job,
    ctx,
    tenantId,
    organizationId,
    batchSize,
    baseFilter: {
      tenantId,
      organizationId,
      createdAt: { $lt: unpaidCutoff },
      $or: [
        { status: 'pending' },
        { status: 'processing', gatewayTransactionId: null },
        { status: 'processing', paymentStatus: 'pending' },
      ],
    },
  })

  // Pass 2: active processing sessions with gateway payment activity retain
  // the longer expiry window (2h default).
  await expireStaleBatch({
    em,
    commandBus,
    job,
    ctx,
    tenantId,
    organizationId,
    batchSize,
    baseFilter: {
      tenantId,
      organizationId,
      status: 'processing',
      gatewayTransactionId: { $ne: null },
      $or: [
        { paymentStatus: null },
        { paymentStatus: { $ne: 'pending' } },
      ],
      createdAt: { $lt: processingCutoff },
    },
  })
}
