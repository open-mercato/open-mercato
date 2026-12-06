import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutTransaction } from '../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('checkout').child({ component: 'transaction-expiry' })

export const CHECKOUT_EXPIRY_QUEUE = 'checkout-transaction-expiry'

const EXPIRY_TIMEOUT_MS = 2 * 60 * 60 * 1000 // 2 hours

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
}

function buildCommandContext(ctx: HandlerContext, organizationId: string, tenantId: string): CommandRuntimeContext {
  return {
    container: { resolve: ctx.resolve } as unknown as CommandRuntimeContext['container'],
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

export default async function handle(job: QueuedJob<CheckoutExpiryJob>, ctx: HandlerContext): Promise<void> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  const commandBus = ctx.resolve('commandBus') as CommandBus
  const batchSize = job.payload?.batchSize ?? 100
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('[internal] batchSize must be a positive safe integer')
  }
  const cutoff = new Date(Date.now() - EXPIRY_TIMEOUT_MS)

  if (!job.payload?.tenantId || !job.payload?.organizationId) {
    throw new Error('[internal] tenantId and organizationId are required in CheckoutExpiryJob')
  }

  const { tenantId, organizationId } = job.payload

  // Keyset pages advance even when every row remains processing. An offset
  // would skip rows as successful expiry removes them from the result set.
  let cursor: { createdAt: Date; id: string } | undefined
  while (true) {
    const staleTransactions = await findWithDecryption(
      em,
      CheckoutTransaction,
      {
        status: 'processing',
        createdAt: { $lt: cutoff },
        ...(cursor ? {
          $or: [
            { createdAt: { $gt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { $gt: cursor.id } },
          ],
        } : {}),
        tenantId,
        organizationId,
      },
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
