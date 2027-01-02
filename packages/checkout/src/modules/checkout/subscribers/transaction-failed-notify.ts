import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { notificationTypes } from '../notifications'
import { dispatchCheckoutEmailJob } from '../lib/emailQueue'
import { formatCheckoutNotificationAmount } from '../lib/notificationFormat'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('checkout').child({ component: 'transaction-failed-notify' })

export const metadata = {
  event: 'checkout.transaction.failed',
  persistent: true,
  id: 'checkout:transaction-failed-notify',
}

type FailedPayload = {
  transactionId: string
  linkId: string
  slug?: string | null
  status: string
  amount?: number | null
  amountExact?: string | null
  currency?: string | null
  tenantId: string
  organizationId: string
}

export default async function handle(payload: FailedPayload) {
  if (!payload.transactionId || !payload.tenantId || !payload.organizationId) return

  try {
    const container = await createRequestContainer()
    const notificationService = resolveNotificationService(container)
    const typeDef = notificationTypes.find((n) => n.type === 'checkout.transaction.failed')

    if (typeDef) {
      const currency = (payload.currency ?? '').trim()
      const amount = await formatCheckoutNotificationAmount(container, {
        amount: payload.amount,
        amountExact: payload.amountExact,
        currency,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })
      const input = buildFeatureNotificationFromType(typeDef, {
        requiredFeature: 'checkout.view',
        bodyVariables: {
          amount,
          currency,
        },
        sourceEntityType: 'checkout:checkout_transaction',
        sourceEntityId: payload.transactionId,
        groupKey: payload.transactionId,
        linkHref: `/backend/checkout/transactions/${payload.transactionId}`,
      })
      await notificationService.createForFeature(input, {
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })
    }
  } catch (err) {
    logger.error('notification failed', { transactionId: payload.transactionId, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'checkout',
      code: 'checkout.transaction_failed_notification_failed',
      attributes: { transactionId: payload.transactionId },
    })
  }

  try {
    await dispatchCheckoutEmailJob({
      type: 'error',
      transactionId: payload.transactionId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
  } catch (err) {
    logger.error('email enqueue failed', { transactionId: payload.transactionId, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'checkout',
      code: 'checkout.transaction_failed_email_enqueue_failed',
      attributes: { transactionId: payload.transactionId },
    })
  }
}
