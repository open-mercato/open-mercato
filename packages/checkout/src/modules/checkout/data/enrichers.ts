import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { EnricherContext, ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutTransaction } from './entities'
import { resolveCheckoutPayerDisplayName } from '../lib/notificationFormat'

const logger = createLogger('checkout').child({ component: 'notification-enricher' })

const NOTIFICATION_TARGET_ENTITY = 'notifications:notification'
const COMPLETED_NOTIFICATION_TYPE = 'checkout.transaction.completed'
const PERSONALIZED_COMPLETED_BODY_KEY = 'checkout.notifications.transaction.completed.body'
const ANONYMOUS_COMPLETED_BODY_KEY = 'checkout.notifications.transaction.completed.bodyAnonymous'
const REQUIRED_PII_FEATURES = ['checkout.view', 'checkout.viewPii']
const ENRICHER_TIMEOUT_MS = 2000

type NotificationRecord = Record<string, unknown> & {
  id?: string
  type?: string
  body?: string | null
  bodyKey?: string | null
  bodyVariables?: Record<string, string> | null
  sourceEntityId?: string | null
}

function isCompletedCheckoutNotification(record: NotificationRecord): boolean {
  return record.type === COMPLETED_NOTIFICATION_TYPE
}

function sanitizeAnonymousVariables(
  variables: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!variables) return null
  if (!('customerName' in variables)) return { ...variables }
  const { customerName: _omitted, ...rest } = variables
  return rest
}

function toAnonymousNotification(record: NotificationRecord): NotificationRecord {
  const sanitizedVariables = sanitizeAnonymousVariables(record.bodyVariables)
  const shouldRewriteBodyKey =
    record.bodyKey === PERSONALIZED_COMPLETED_BODY_KEY || !record.bodyKey
  const shouldRewriteBody =
    record.body === PERSONALIZED_COMPLETED_BODY_KEY ||
    (typeof record.body === 'string' && record.body.includes('{customerName}'))

  return {
    ...record,
    ...(shouldRewriteBodyKey ? { bodyKey: ANONYMOUS_COMPLETED_BODY_KEY } : {}),
    ...(shouldRewriteBody ? { body: ANONYMOUS_COMPLETED_BODY_KEY } : {}),
    bodyVariables: sanitizedVariables,
  }
}

function toPersonalizedNotification(
  record: NotificationRecord,
  customerName: string,
): NotificationRecord {
  const baseVariables = sanitizeAnonymousVariables(record.bodyVariables) ?? {}
  const shouldRewriteBody =
    record.body === ANONYMOUS_COMPLETED_BODY_KEY ||
    record.body === PERSONALIZED_COMPLETED_BODY_KEY ||
    !record.body

  return {
    ...record,
    bodyKey: PERSONALIZED_COMPLETED_BODY_KEY,
    ...(shouldRewriteBody ? { body: PERSONALIZED_COMPLETED_BODY_KEY } : {}),
    bodyVariables: {
      ...baseVariables,
      customerName,
    },
  }
}

function resolveRbacService(container: unknown): Pick<RbacService, 'loadAcl' | 'userHasAllFeatures'> | null {
  if (!container || typeof (container as AwilixContainer).resolve !== 'function') return null
  try {
    return (container as AwilixContainer).resolve('rbacService') as Pick<
      RbacService,
      'loadAcl' | 'userHasAllFeatures'
    >
  } catch {
    return null
  }
}

/**
 * Live per-request enrichment for `checkout.transaction.completed` notifications.
 *
 * Payer PII is never stored in `notifications` rows or cached list payloads. Instead,
 * this enricher checks live organization-scoped `checkout.view` + `checkout.viewPii`
 * permissions on every read and resolves payer details from the current
 * `CheckoutTransaction` row (honoring revocations and GDPR customer erasure immediately).
 */
export const checkoutTransactionNotificationEnricher: ResponseEnricher<NotificationRecord, NotificationRecord> = {
  id: 'checkout.transaction-completed-notification',
  targetEntity: NOTIFICATION_TARGET_ENTITY,
  priority: 10,
  timeout: ENRICHER_TIMEOUT_MS,
  critical: false,

  async enrichOne(record, context) {
    const enriched = await this.enrichMany!([record], context)
    return enriched[0]
  },

  async enrichMany(records, context: EnricherContext): Promise<NotificationRecord[]> {
    if (records.length === 0) return []

    const hasCheckoutNotification = records.some(isCompletedCheckoutNotification)
    if (!hasCheckoutNotification) return records

    const tenantId = context.tenantId || null
    const userId = context.userId || null
    const selectedOrgId = context.organizationId || null
    const em = context.em as EntityManager | undefined
    const rbacService = resolveRbacService(context.container)

    if (!tenantId || !userId || !em || !rbacService) {
      return records.map((record) =>
        isCompletedCheckoutNotification(record) ? toAnonymousNotification(record) : record,
      )
    }

    const transactionIds = Array.from(
      new Set(
        records
          .filter(isCompletedCheckoutNotification)
          .map((record) => record.sourceEntityId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    )

    if (transactionIds.length === 0) {
      return records.map((record) =>
        isCompletedCheckoutNotification(record) ? toAnonymousNotification(record) : record,
      )
    }

    const payerNameByTransactionId = new Map<string, string>()

    try {
      if (selectedOrgId) {
        const canViewPii = await rbacService.userHasAllFeatures(userId, REQUIRED_PII_FEATURES, {
          tenantId,
          organizationId: selectedOrgId,
        })
        if (canViewPii) {
          const transactions = await findWithDecryption(
            em,
            CheckoutTransaction,
            {
              id: { $in: transactionIds },
              tenantId,
              organizationId: selectedOrgId,
            } as FilterQuery<CheckoutTransaction>,
            undefined,
            { tenantId, organizationId: selectedOrgId },
          )
          for (const tx of transactions) {
            const payerName = resolveCheckoutPayerDisplayName(tx)
            if (payerName) payerNameByTransactionId.set(tx.id, payerName)
          }
        }
      } else {
        const acl = await rbacService.loadAcl(userId, { tenantId, organizationId: null })
        const allowedOrganizations = acl.organizations
        if (allowedOrganizations === null || allowedOrganizations.length > 0) {
          const scopeWhere: FilterQuery<CheckoutTransaction> = {
            id: { $in: transactionIds },
            tenantId,
            ...(allowedOrganizations !== null ? { organizationId: { $in: allowedOrganizations } } : {}),
          }
          const scopedRows = await em.find(CheckoutTransaction, scopeWhere, {
            fields: ['id', 'organizationId'],
          })
          const idsByOrg = new Map<string, string[]>()
          for (const row of scopedRows) {
            if (!row.organizationId) continue
            const bucket = idsByOrg.get(row.organizationId) ?? []
            bucket.push(row.id)
            idsByOrg.set(row.organizationId, bucket)
          }
          for (const [orgId, orgTxIds] of idsByOrg.entries()) {
            const canViewPii = await rbacService.userHasAllFeatures(userId, REQUIRED_PII_FEATURES, {
              tenantId,
              organizationId: orgId,
            })
            if (!canViewPii) continue
            const transactions = await findWithDecryption(
              em,
              CheckoutTransaction,
              {
                id: { $in: orgTxIds },
                tenantId,
                organizationId: orgId,
              } as FilterQuery<CheckoutTransaction>,
              undefined,
              { tenantId, organizationId: orgId },
            )
            for (const tx of transactions) {
              const payerName = resolveCheckoutPayerDisplayName(tx)
              if (payerName) payerNameByTransactionId.set(tx.id, payerName)
            }
          }
        }
      }
    } catch (err) {
      logger.warn('failed to resolve checkout notification payer details; failing closed to anonymous copy', {
        tenantId,
        organizationId: selectedOrgId,
        err,
      })
      reportTelemetryError(err, {
        module: 'checkout',
        code: 'checkout.notification_enricher_failed',
        attributes: { tenantId },
      })
      return records.map((record) =>
        isCompletedCheckoutNotification(record) ? toAnonymousNotification(record) : record,
      )
    }

    return records.map((record) => {
      if (!isCompletedCheckoutNotification(record)) return record
      const txId = typeof record.sourceEntityId === 'string' ? record.sourceEntityId : null
      const customerName = txId ? payerNameByTransactionId.get(txId) ?? null : null
      if (!customerName) return toAnonymousNotification(record)
      return toPersonalizedNotification(record, customerName)
    })
  },
}

export const enrichers: ResponseEnricher[] = [checkoutTransactionNotificationEnricher]
