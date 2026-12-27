import type { EntityManager } from '@mikro-orm/postgresql'
import {
  buildBatchNotificationFromType,
  buildFeatureNotificationFromType,
} from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { creditLimitExceededNotification } from '../notifications'
import type { CommerceScope, ReserveCreditSourceType } from '../services/customerCreditService'
import { resolveAccountManagerUserId, resolveCustomerEntitySummary } from './creditIdentity'

const logger = createLogger('customer_groups').child({ component: 'credit-notifications' })

export const CREDIT_PANEL_TAB_ID = 'customer_groups.injection.credit-panel'
export const CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY = 'customer_groups.notifications.creditLimitExceeded.bodyWithCustomer'
export const CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY = 'customer_groups.notifications.creditLimitExceeded.auditBody'
export const CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY = 'customer_groups.notifications.creditLimitExceeded.auditBodyWithCustomer'

type CreditLimitExceededFacts = {
  creditAccountId: string
  customerId: string
  currencyCode: string
  exposure: MoneySnapshot
  creditLimit: MoneySnapshot
}

export type CreditLimitExceededNotificationInput =
  | (CreditLimitExceededFacts & {
      reason: 'refused'
      requestedAmount: MoneySnapshot
      sourceType: ReserveCreditSourceType
      sourceId: string
    })
  | (CreditLimitExceededFacts & { reason: 'audit' })

type ManagerNotificationInput = Parameters<NotificationService['createBatch']>[0]
type ManagerNotificationOptions = Parameters<NotificationService['createBatch']>[2]
type CreditManagersNotificationInput = Parameters<NotificationService['createForFeature']>[0]

export type AccountManagerOrCreditManagersDelivery = {
  managerUserId: string | null
  toManager: (recipientUserId: string) => ManagerNotificationInput
  toCreditManagers: () => CreditManagersNotificationInput
  managerOptions?: ManagerNotificationOptions
}

export async function notifyAccountManagerOrCreditManagers(
  notifications: NotificationService,
  scope: CommerceScope,
  delivery: AccountManagerOrCreditManagersDelivery,
): Promise<void> {
  if (delivery.managerUserId) {
    try {
      const input = delivery.toManager(delivery.managerUserId)
      await (delivery.managerOptions
        ? notifications.createBatch(input, scope, delivery.managerOptions)
        : notifications.createBatch(input, scope))
      return
    } catch (error) {
      if (!isCrudHttpError(error) || error.status !== 404) throw error
      logger.warn('Account manager is not a live user of the organization; notifying credit managers instead', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        managerUserId: delivery.managerUserId,
      })
    }
  }
  await notifications.createForFeature(delivery.toCreditManagers(), scope)
}

function creditTabHrefForKind(
  customerId: string,
  kind: 'company' | 'person' | null | undefined,
): string | undefined {
  if (kind === 'company') return `/backend/customers/companies-v2/${customerId}?tab=${CREDIT_PANEL_TAB_ID}`
  if (kind === 'person') return `/backend/customers/people-v2/${customerId}?tab=${CREDIT_PANEL_TAB_ID}`
  return undefined
}

function bodyOf(
  input: CreditLimitExceededNotificationInput,
  customerName: string | null,
): { bodyKey?: string; bodyVariables: Record<string, string> } {
  const common: Record<string, string> = {
    exposure: input.exposure.amount,
    creditLimit: input.creditLimit.amount,
    currencyCode: input.creditLimit.currencyCode,
    ...(customerName ? { customerName } : {}),
  }
  if (input.reason === 'audit') {
    return {
      bodyKey: customerName
        ? CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY
        : CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY,
      bodyVariables: common,
    }
  }
  return {
    ...(customerName ? { bodyKey: CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY } : {}),
    bodyVariables: { ...common, requestedAmount: input.requestedAmount.amount },
  }
}

// Two callers share this notification: the limit-exceeded subscriber (a refused
// reservation) and the exposure audit (a drifting account above its limit), which never
// emits `credit.limit_exceeded`. A refusal with `sourceType: 'order'` is a reinstatement
// and is notified per order as `credit.reinstatement_refused` (spec §10.2), so it sends
// nothing here.
export async function createCreditLimitExceededNotification(
  container: SoftResolver,
  em: EntityManager,
  scope: CommerceScope,
  input: CreditLimitExceededNotificationInput,
): Promise<void> {
  if (input.reason === 'refused' && input.sourceType === 'order') {
    logger.debug('Reinstatement refusal is notified as credit.reinstatement_refused', {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      creditAccountId: input.creditAccountId,
      orderId: input.sourceId,
    })
    return
  }
  if (!isModuleEnabled('notifications')) return
  const notifications = tryResolve<NotificationService>(container, 'notificationService')
  if (!notifications) return

  const type = creditLimitExceededNotification
  const customer = isModuleEnabled('customers')
    ? await resolveCustomerEntitySummary(em, container, input.customerId, scope)
    : null
  const { bodyKey, bodyVariables } = bodyOf(input, customer?.displayName ?? null)
  const options = {
    bodyVariables,
    sourceEntityType: 'customer_groups:credit_account',
    sourceEntityId: input.creditAccountId,
    linkHref: creditTabHrefForKind(input.customerId, customer?.kind),
    groupKey: `${type.type}:${input.creditAccountId}`,
  }
  const content = bodyKey ? { bodyKey, body: bodyKey } : {}
  const managerUserId = isModuleEnabled('customers')
    ? await resolveAccountManagerUserId(em, input.customerId, scope)
    : null

  await notifyAccountManagerOrCreditManagers(notifications, scope, {
    managerUserId,
    toManager: (recipientUserId) => ({
      ...buildBatchNotificationFromType(type, { ...options, recipientUserIds: [recipientUserId] }),
      ...content,
    }),
    toCreditManagers: () => ({
      ...buildFeatureNotificationFromType(type, { ...options, requiredFeature: 'customer_groups.credit.manage' }),
      ...content,
      restrictRecipientsToOrganization: true,
    }),
  })
}
