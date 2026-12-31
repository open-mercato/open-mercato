import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { CheckoutTransaction } from '../data/entities'
import { reportGatewayStatusSyncFailure } from '../lib/gateway-status-sync'
import { checkoutStatusAfterRefund, isRefundStatus, readGatewaySettlement } from '../lib/gateway-settlement'
import { isIdempotentCheckoutTransactionStatusConflict } from '../lib/utils'

export const metadata = {
  event: 'payment_gateways.payment.captured',
  persistent: true,
  id: 'checkout-gateway-payment-captured',
}

export async function applySettlement(
  payload: { paymentId?: string; transactionId?: string },
  { organizationId, tenantId }: { organizationId?: string | null; tenantId?: string | null },
  refundOnly = false,
) {
  if (!payload.paymentId) return
  if (!organizationId || !tenantId) {
    throw new Error('[internal] Checkout gateway status update requires trusted event scope')
  }
  const container = await createRequestContainer()
  const commandBus = container.resolve('commandBus') as CommandBus
  const em = container.resolve('em') as EntityManager
  const scope = { organizationId, tenantId }
  const findCheckoutTransaction = (refresh = false) => em.findOne(
    CheckoutTransaction,
    { id: payload.paymentId, ...scope },
    refresh ? { refresh: true } : undefined,
  )
  const refundLateCapture = async (checkoutTransaction: CheckoutTransaction) => {
    const gatewayTransactionId = payload.transactionId ?? checkoutTransaction.gatewayTransactionId
    if (!gatewayTransactionId) {
      throw new Error('[internal] Cannot refund late checkout capture without a gateway transaction id')
    }
    const paymentGatewayService = container.resolve('paymentGatewayService') as PaymentGatewayService
    const refundResult = await paymentGatewayService.refundPayment(
      gatewayTransactionId,
      undefined,
      'Checkout transaction expired before payment capture was received',
      scope,
      `checkout-late-capture-${payload.paymentId}`,
    )
    if (refundResult.status !== 'refunded') {
      reportGatewayStatusSyncFailure(
        new Error(`Gateway returned ${refundResult.status} while refunding a late checkout capture`),
        {
          event: metadata.event,
          paymentId: payload.paymentId,
          organizationId,
          tenantId,
        },
      )
    }
    await commandBus.execute('checkout.transaction.updateStatus', {
      input: {
        id: payload.paymentId,
        status: 'expired',
        paymentStatus: refundResult.status,
        gatewayTransactionId,
        ...scope,
      },
      ctx: {
        container,
        auth: null,
        tenantId,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      },
    })
  }

  const transaction = await findCheckoutTransaction()
  if (!transaction) return
  const gatewayTransactionId = payload.transactionId ?? transaction.gatewayTransactionId
  if (!gatewayTransactionId || (transaction.gatewayTransactionId && transaction.gatewayTransactionId !== gatewayTransactionId)) return
  const paymentStatus = await readGatewaySettlement(container, em, gatewayTransactionId, transaction, scope)
  if (isRefundStatus(paymentStatus)) {
    const status = checkoutStatusAfterRefund(transaction.status, paymentStatus)
    if (transaction.status === status && transaction.paymentStatus === paymentStatus) return
    await commandBus.execute('checkout.transaction.updateStatus', {
      input: { id: payload.paymentId, status, paymentStatus, gatewayTransactionId, ...scope },
      ctx: {
        container,
        auth: null,
        tenantId,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      },
    })
    return
  }
  if (refundOnly || paymentStatus !== 'captured' || transaction.paymentStatus === 'refunded') return
  if (transaction.status === 'completed' && transaction.paymentStatus === 'captured') return
  if (transaction.status === 'expired') {
    try {
      await refundLateCapture(transaction)
    } catch (error) {
      reportGatewayStatusSyncFailure(error, {
        event: metadata.event,
        paymentId: payload.paymentId,
        organizationId,
        tenantId,
      })
      throw error
    }
    return
  }

  try {
    await commandBus.execute('checkout.transaction.updateStatus', {
      input: {
        id: payload.paymentId,
        status: 'completed',
        paymentStatus: 'captured',
        gatewayTransactionId,
        organizationId,
        tenantId,
      },
      ctx: {
        container,
        auth: null,
        tenantId,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      },
    })
  } catch (error) {
    const latestTransaction = await findCheckoutTransaction(true)
    if (latestTransaction?.status === 'expired') {
      try {
        await refundLateCapture(latestTransaction)
      } catch (refundError) {
        reportGatewayStatusSyncFailure(refundError, {
          event: metadata.event,
          paymentId: payload.paymentId,
          organizationId,
          tenantId,
        })
        throw refundError
      }
      return
    }
    const context = { event: metadata.event, paymentId: payload.paymentId, organizationId, tenantId }
    if ((isCrudHttpError(error) && error.status === 404) || isIdempotentCheckoutTransactionStatusConflict(error)) {
      reportGatewayStatusSyncFailure(error, context)
      return
    }
    getTelemetryRuntime()?.reportError(error, {
      module: 'checkout',
      code: 'checkout.gateway_payment_captured_update_status_failed',
      attributes: context,
    })
    throw error
  }
}

export default async function handle(
  payload: Parameters<typeof applySettlement>[0],
  scope: Parameters<typeof applySettlement>[1],
) {
  return applySettlement(payload, scope)
}
