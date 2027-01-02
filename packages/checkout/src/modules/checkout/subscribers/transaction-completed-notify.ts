import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutTransaction } from '../data/entities'
import { notificationTypes } from '../notifications'
import { dispatchCheckoutEmailJob } from '../lib/emailQueue'
import { formatCheckoutNotificationAmount } from '../lib/notificationFormat'

const logger = createLogger('checkout').child({ component: 'transaction-completed-notify' })
const ANONYMOUS_COMPLETED_BODY_KEY = 'checkout.notifications.transaction.completed.bodyAnonymous'

export const metadata = {
  event: 'checkout.transaction.completed',
  persistent: true,
  id: 'checkout:transaction-completed-notify',
}

type CompletedPayload = {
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

export default async function handle(payload: CompletedPayload) {
  if (!payload.transactionId || !payload.tenantId || !payload.organizationId) return

  try {
    const container = await createRequestContainer()
    const notificationService = resolveNotificationService(container)
    const typeDef = notificationTypes.find((n) => n.type === 'checkout.transaction.completed')

    if (typeDef) {
      const scope = {
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      }
      // Isolate subscriber reads from the event dispatcher's identity map.
      const em = (container.resolve('em') as EntityManager).fork()
      const transaction = await findOneWithDecryption(
        em,
        CheckoutTransaction,
        {
          id: payload.transactionId,
          organizationId: payload.organizationId,
          tenantId: payload.tenantId,
        },
        undefined,
        scope,
      )
      const currency = (transaction?.currencyCode ?? payload.currency ?? '').trim()
      const amount = await formatCheckoutNotificationAmount(container, {
        amount: transaction?.amount ?? payload.amount,
        amountExact: transaction?.amount ?? payload.amountExact,
        currency,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })

      // Persist only anonymous payment details in notifications rows (zero payer PII
      // stored in DB, SSE, or list caches). Payer name is resolved live on read by
      // `checkout.transaction-completed-notification` only when the reader currently holds
      // `checkout.view` + `checkout.viewPii` and the transaction has not been erased.
      const input = buildFeatureNotificationFromType(
        {
          ...typeDef,
          bodyKey: ANONYMOUS_COMPLETED_BODY_KEY,
        },
        {
          sourceEntityType: 'checkout:checkout_transaction',
          sourceEntityId: payload.transactionId,
          groupKey: payload.transactionId,
          linkHref: `/backend/checkout/transactions/${payload.transactionId}`,
          requiredFeature: 'checkout.view',
          bodyVariables: { amount, currency },
        },
      )
      await notificationService.createForFeature(
        { ...input, restrictRecipientsToOrganization: true },
        scope,
      )
    }
  } catch (err) {
    logger.error('notification failed', { transactionId: payload.transactionId, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'checkout',
      code: 'checkout.transaction_completed_notification_failed',
      attributes: { transactionId: payload.transactionId },
    })
  }

  try {
    await dispatchCheckoutEmailJob({
      type: 'success',
      transactionId: payload.transactionId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
  } catch (err) {
    logger.error('email enqueue failed', { transactionId: payload.transactionId, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'checkout',
      code: 'checkout.transaction_completed_email_enqueue_failed',
      attributes: { transactionId: payload.transactionId },
    })
  }
}
