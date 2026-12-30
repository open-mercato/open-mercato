import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import {
  buildBatchNotificationFromType,
  buildFeatureNotificationFromType,
} from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import {
  getRecipientUserIdsForFeature,
  getScopedNotificationRecipientUserIds,
} from '@open-mercato/core/modules/notifications/lib/notificationRecipients'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutTransaction } from '../data/entities'
import { notificationTypes } from '../notifications'
import { dispatchCheckoutEmailJob } from '../lib/emailQueue'
import { formatCheckoutNotificationAmount, resolveCheckoutPayerDisplayName } from '../lib/notificationFormat'

const logger = createLogger('checkout').child({ component: 'transaction-completed-notify' })
const ANONYMOUS_COMPLETED_BODY_KEY = 'checkout.notifications.transaction.completed.bodyAnonymous'
const FEATURE_AUTHORIZATION_BATCH_SIZE = 200

async function filterUsersByOrganizationFeaturesBatched(
  rbacService: Pick<RbacService, 'filterUsersByOrganizationFeatures'>,
  userIds: string[],
  scope: { tenantId: string; organizationId: string },
  requiredFeatures: string[],
): Promise<string[]> {
  const uniqueUserIds = Array.from(new Set(userIds))
  const allowedUserIds: string[] = []
  for (let offset = 0; offset < uniqueUserIds.length; offset += FEATURE_AUTHORIZATION_BATCH_SIZE) {
    const chunk = uniqueUserIds.slice(offset, offset + FEATURE_AUTHORIZATION_BATCH_SIZE)
    const allowed = await rbacService.filterUsersByOrganizationFeatures(chunk, scope, requiredFeatures)
    allowedUserIds.push(...allowed)
  }
  return allowedUserIds
}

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
      const customerName = resolveCheckoutPayerDisplayName(transaction)
      const baseOptions = {
        sourceEntityType: 'checkout:checkout_transaction',
        sourceEntityId: payload.transactionId,
        groupKey: payload.transactionId,
        linkHref: `/backend/checkout/transactions/${payload.transactionId}`,
      }
      const anonymousTypeDef = {
        ...typeDef,
        bodyKey: ANONYMOUS_COMPLETED_BODY_KEY,
      }

      if (!customerName) {
        const input = buildFeatureNotificationFromType(anonymousTypeDef, {
          ...baseOptions,
          requiredFeature: 'checkout.view',
          bodyVariables: { amount, currency },
        })
        await notificationService.createForFeature(
          { ...input, restrictRecipientsToOrganization: true },
          scope,
        )
      } else {
        const personalizedInput = buildFeatureNotificationFromType(typeDef, {
          ...baseOptions,
          requiredFeature: 'checkout.view',
          bodyVariables: {
            customerName,
            amount,
            currency,
          },
        })
        const piiNotifications = await notificationService.createForFeature(
          {
            ...personalizedInput,
            restrictRecipientsToOrganization: true,
            additionalRequiredFeatures: ['checkout.viewPii'],
          },
          scope,
        )

        const db = em.getKysely()
        const candidateUserIds = await getRecipientUserIdsForFeature(db, payload.tenantId, 'checkout.view')
        if (candidateUserIds.length > 0) {
          const rbacService = container.resolve('rbacService') as Pick<RbacService, 'filterUsersByOrganizationFeatures'>
          const viewAllowed = await filterUsersByOrganizationFeaturesBatched(
            rbacService,
            candidateUserIds,
            scope,
            ['checkout.view'],
          )
          const piiAllowed = new Set<string>([
            ...piiNotifications.map((notification) => notification.recipientUserId),
            ...(viewAllowed.length > 0
              ? await filterUsersByOrganizationFeaturesBatched(rbacService, viewAllowed, scope, ['checkout.viewPii'])
              : []),
          ])
          const nonPiiUserIds = viewAllowed.filter((userId) => !piiAllowed.has(userId))
          if (nonPiiUserIds.length > 0) {
            const scopedNonPiiUserIds = await getScopedNotificationRecipientUserIds(
              db,
              payload.tenantId,
              payload.organizationId,
              nonPiiUserIds,
            )
            if (scopedNonPiiUserIds.length > 0) {
              const anonymousInput = buildBatchNotificationFromType(anonymousTypeDef, {
                ...baseOptions,
                recipientUserIds: scopedNonPiiUserIds,
                bodyVariables: { amount, currency },
              })
              await notificationService.createBatch(anonymousInput, scope)
            }
          }
        }
      }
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
