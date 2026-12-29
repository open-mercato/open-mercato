import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { reportGatewayStatusSyncFailure } from '../lib/gateway-status-sync'
import { isIdempotentCheckoutTransactionStatusConflict } from '../lib/utils'

export const metadata = {
  event: 'payment_gateways.payment.authorized',
  persistent: true,
  id: 'checkout-gateway-payment-authorized',
}

export default async function handle(
  payload: { paymentId?: string; transactionId?: string },
  { organizationId, tenantId }: { organizationId?: string | null; tenantId?: string | null },
) {
  if (!payload.paymentId) return
  if (!organizationId || !tenantId) {
    throw new Error('[internal] Checkout gateway status update requires trusted event scope')
  }
  const container = await createRequestContainer()
  const commandBus = container.resolve('commandBus') as CommandBus
  try {
    await commandBus.execute('checkout.transaction.updateStatus', {
      input: {
        id: payload.paymentId,
        status: 'completed',
        paymentStatus: 'authorized',
        gatewayTransactionId: payload.transactionId ?? null,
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
    const context = { event: metadata.event, paymentId: payload.paymentId, organizationId, tenantId }
    if ((isCrudHttpError(error) && error.status === 404) || isIdempotentCheckoutTransactionStatusConflict(error)) {
      reportGatewayStatusSyncFailure(error, context)
      return
    }
    getTelemetryRuntime()?.reportError(error, {
      module: 'checkout',
      code: 'checkout.gateway_payment_authorized_update_status_failed',
      attributes: context,
    })
    throw error
  }
}
