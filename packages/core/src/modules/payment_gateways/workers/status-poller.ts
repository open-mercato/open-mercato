import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { runPaymentMaintenanceTenant } from '../database'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { IntegrationLogService } from '../../integrations/lib/log-service'
import type { PaymentGatewayService } from '../lib/gateway-service'

const logger = createLogger('payment_gateways')

type PollerJobPayload = {
  statusDelivery?: unknown
  scope?: {
    organizationId?: string
    tenantId?: string
    providerKey?: string
  }
  limit?: number
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export const metadata: WorkerMeta = {
  queue: 'payment-gateways-status-poller',
  id: 'payment-gateways:status-poller',
  concurrency: 2,
}

export default async function handle(job: QueuedJob<PollerJobPayload>, ctx: HandlerContext): Promise<void> {
  if (job.payload.statusDelivery !== undefined) {
    const { paymentStatusRecoverySchema, recoverPaymentStatusEvents } = await import('../lib/status-events')
    const target = paymentStatusRecoverySchema.parse(job.payload.statusDelivery)
    return runPaymentMaintenanceTenant(target, ctx, (container) =>
      recoverPaymentStatusEvents(container.resolve<EntityManager>('em'), target))
  }
  const service = ctx.resolve<PaymentGatewayService>('paymentGatewayService')
  const transactions = await service.listTransactionsForStatusPolling({
    organizationId: job.payload.scope?.organizationId,
    tenantId: job.payload.scope?.tenantId,
    providerKey: job.payload.scope?.providerKey,
    limit: job.payload.limit ?? 100,
  })

  for (const transaction of transactions) {
    try {
      await runPaymentMaintenanceTenant(transaction, ctx, async (container) => {
        const tenantService = container.resolve<PaymentGatewayService>('paymentGatewayService')
        const integrationLogService = container.resolve<IntegrationLogService>('integrationLogService')
        try {
          await tenantService.getPaymentStatus(transaction.id, {
            organizationId: transaction.organizationId,
            tenantId: transaction.tenantId,
          })
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Unknown polling error'
          await integrationLogService.write({
            integrationId: `gateway_${transaction.providerKey}`,
            scopeEntityType: 'payment_transaction',
            scopeEntityId: transaction.id,
            level: 'error',
            // The cause belongs in the message, not only in `payload`: the payload is
            // the durable record and never leaves the database, so an operator paged by
            // the reported error would otherwise learn only that a gateway failed.
            message: `Payment status polling failed: ${message}`,
            code: 'payment_gateways.status_poll_failed',
            payload: {
              transactionId: transaction.id,
              message,
            },
          }, {
            organizationId: transaction.organizationId,
            tenantId: transaction.tenantId,
          })
        }
      })
    } catch (error) {
      logger.error('Payment status maintenance failed', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'payment_gateways', code: 'payment_gateways.status_maintenance_failed' })
    }
  }
}
