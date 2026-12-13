import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { PushNotificationDelivery } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [],
  }
}

function buildDeliveryWhere(scope: PrivacyScope, userId: string): FilterQuery<PushNotificationDelivery> {
  if (!scope.organizationId) {
    return { userId, tenantId: scope.tenantId }
  }
  return {
    userId,
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

async function loadUserDeliveries(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<PushNotificationDelivery[]> {
  return findWithDecryption(
    em,
    PushNotificationDelivery,
    buildDeliveryWhere(scope, userId),
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
}

export async function deletePushNotificationDeliveriesForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !userId || !UUID_RE.test(userId)) {
    return emptyEraseResult()
  }

  const rows = await loadUserDeliveries(em, scope, userId)
  if (rows.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = rows.map((row) => ({
    entityType: 'push_notifications:push_notification_delivery',
    recordId: row.id,
    organizationId: row.organizationId ?? null,
  }))

  if (!opts?.dryRun) {
    await em.nativeDelete(PushNotificationDelivery, {
      id: { $in: rows.map((row) => row.id) },
      tenantId: scope.tenantId,
    })
  }

  return {
    deleted: rows.length,
    anonymized: 0,
    retained: [],
    touched: deletedRefs,
    deletedRefs,
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [
      { table: 'push_notification_deliveries', action: 'delete', count: rows.length },
    ],
  }
}

export function createPushNotificationsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const rows = await loadUserDeliveries(em, request.scope, request.subject.id)
      return {
        sections: rows.length > 0 ? [{ key: 'push_notification_deliveries', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const rows = await loadUserDeliveries(em, request.scope, request.subject.id)
      if (rows.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'push_notification_deliveries',
            records: rows.map((row) => ({
              id: row.id,
              notificationId: row.notificationId ?? null,
              notificationTypeId: row.notificationTypeId,
              userDeviceId: row.userDeviceId,
              provider: row.provider,
              silent: row.silent,
              status: row.status,
              attempts: row.attempts,
              lastError: row.lastError ?? null,
              payload: row.payload,
              organizationId: row.organizationId ?? null,
              createdAt: toIso(row.createdAt),
              sentAt: toIso(row.sentAt),
              nextRetryAt: toIso(row.nextRetryAt),
              updatedAt: toIso(row.updatedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return emptyEraseResult()
      }
      const userId = request.subject.id
      const run = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> =>
        deletePushNotificationDeliveriesForUser(ownerTx ?? em, request.scope, userId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
