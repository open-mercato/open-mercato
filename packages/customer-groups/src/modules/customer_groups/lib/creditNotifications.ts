import type { EntityManager } from '@mikro-orm/postgresql'
import {
  buildBatchNotificationFromType,
  buildFeatureNotificationFromType,
} from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { creditLimitExceededNotification } from '../notifications'
import type { CommerceScope, ReserveCreditSourceType } from '../services/customerCreditService'
import { resolveAccountManagerUserId, resolveCustomerEntityKind } from './creditIdentity'

const logger = createLogger('customer_groups').child({ component: 'credit-notifications' })

export const CREDIT_PANEL_TAB_ID = 'customer_groups.injection.credit-panel'
export const CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY = 'customer_groups.notifications.creditLimitExceeded.auditBody'

type CreditLimitExceededFacts = {
  creditAccountId: string
  customerId: string
  currencyCode: string
  exposure: string
  creditLimit: string
}

export type CreditLimitExceededNotificationInput =
  | (CreditLimitExceededFacts & {
      reason: 'refused'
      requestedAmount: string
      sourceType: ReserveCreditSourceType
      sourceId: string
    })
  | (CreditLimitExceededFacts & { reason: 'audit' })

async function resolveCreditTabHref(
  em: EntityManager,
  customerId: string,
  scope: CommerceScope,
): Promise<string | undefined> {
  if (!isModuleEnabled('customers')) return undefined
  const kind = await resolveCustomerEntityKind(em, customerId, scope)
  if (kind === 'company') return `/backend/customers/companies-v2/${customerId}?tab=${CREDIT_PANEL_TAB_ID}`
  if (kind === 'person') return `/backend/customers/people-v2/${customerId}?tab=${CREDIT_PANEL_TAB_ID}`
  return undefined
}

function bodyOf(input: CreditLimitExceededNotificationInput): { bodyKey?: string; bodyVariables: Record<string, string> } {
  const common = { exposure: input.exposure, creditLimit: input.creditLimit, currencyCode: input.currencyCode }
  if (input.reason === 'audit') return { bodyKey: CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY, bodyVariables: common }
  return { bodyVariables: { ...common, requestedAmount: input.requestedAmount } }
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
  const { bodyKey, bodyVariables } = bodyOf(input)
  const options = {
    bodyVariables,
    sourceEntityType: 'customer_groups:credit_account',
    sourceEntityId: input.creditAccountId,
    linkHref: await resolveCreditTabHref(em, input.customerId, scope),
    groupKey: `${type.type}:${input.creditAccountId}`,
  }
  const content = bodyKey ? { bodyKey, body: bodyKey } : {}
  const managerUserId = isModuleEnabled('customers')
    ? await resolveAccountManagerUserId(em, input.customerId, scope)
    : null

  if (managerUserId) {
    await notifications.createBatch(
      { ...buildBatchNotificationFromType(type, { ...options, recipientUserIds: [managerUserId] }), ...content },
      scope,
    )
    return
  }

  await notifications.createForFeature({
    ...buildFeatureNotificationFromType(type, { ...options, requiredFeature: 'customer_groups.credit.manage' }),
    ...content,
    restrictRecipientsToOrganization: true,
  }, scope)
}
