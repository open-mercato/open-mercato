import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyEraseTableBreakdown,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { Notification, NotificationPreference } from '../data/entities'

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

function buildNotificationWhere(scope: PrivacyScope, userId: string): FilterQuery<Notification> {
  if (!scope.organizationId) {
    return { recipientUserId: userId, tenantId: scope.tenantId }
  }
  return {
    recipientUserId: userId,
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function buildPreferenceWhere(scope: PrivacyScope, userId: string): FilterQuery<NotificationPreference> {
  return { userId, tenantId: scope.tenantId }
}

async function loadUserNotificationRows(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<{ notifications: Notification[]; preferences: NotificationPreference[] }> {
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
  const [notifications, preferences] = await Promise.all([
    findWithDecryption(
      em,
      Notification,
      buildNotificationWhere(scope, userId),
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    ),
    findWithDecryption(
      em,
      NotificationPreference,
      buildPreferenceWhere(scope, userId),
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    ),
  ])
  return { notifications, preferences }
}

export async function deleteNotificationsForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !userId || !UUID_RE.test(userId)) {
    return emptyEraseResult()
  }

  const { notifications, preferences } = await loadUserNotificationRows(em, scope, userId)
  if (notifications.length === 0 && preferences.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = [
    ...notifications.map((row) => ({
      entityType: 'notifications:notification',
      recordId: row.id,
      organizationId: row.organizationId ?? null,
    })),
    ...preferences.map((row) => ({
      entityType: 'notifications:notification_preference',
      recordId: row.id,
      organizationId: null,
    })),
  ]

  const tableBreakdown: PrivacyEraseTableBreakdown[] = []
  if (notifications.length > 0) {
    tableBreakdown.push({ table: 'notifications', action: 'delete', count: notifications.length })
  }
  if (preferences.length > 0) {
    tableBreakdown.push({ table: 'notification_preferences', action: 'delete', count: preferences.length })
  }

  if (!opts?.dryRun) {
    if (notifications.length > 0) {
      await em.nativeDelete(Notification, {
        id: { $in: notifications.map((row) => row.id) },
        tenantId: scope.tenantId,
      })
    }
    if (preferences.length > 0) {
      await em.nativeDelete(NotificationPreference, {
        id: { $in: preferences.map((row) => row.id) },
        tenantId: scope.tenantId,
      })
    }
  }

  return {
    deleted: notifications.length + preferences.length,
    anonymized: 0,
    retained: [],
    touched: deletedRefs,
    deletedRefs,
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown,
  }
}

export function createNotificationsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const { notifications, preferences } = await loadUserNotificationRows(em, request.scope, request.subject.id)
      const sections: PrivacyCountResult['sections'] = []
      if (notifications.length > 0) {
        sections.push({ key: 'notifications', records: notifications.length })
      }
      if (preferences.length > 0) {
        sections.push({ key: 'notification_preferences', records: preferences.length })
      }
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const { notifications, preferences } = await loadUserNotificationRows(em, request.scope, request.subject.id)
      const sections: PrivacyExportResult['sections'] = []
      if (notifications.length > 0) {
        sections.push({
          key: 'notifications',
          records: notifications.map((row) => ({
            id: row.id,
            type: row.type,
            titleKey: row.titleKey ?? null,
            bodyKey: row.bodyKey ?? null,
            titleVariables: row.titleVariables ?? null,
            bodyVariables: row.bodyVariables ?? null,
            title: row.title,
            body: row.body ?? null,
            icon: row.icon ?? null,
            severity: row.severity,
            status: row.status,
            actionData: row.actionData ?? null,
            actionResult: row.actionResult ?? null,
            actionTaken: row.actionTaken ?? null,
            sourceModule: row.sourceModule ?? null,
            sourceEntityType: row.sourceEntityType ?? null,
            sourceEntityId: row.sourceEntityId ?? null,
            linkHref: row.linkHref ?? null,
            groupKey: row.groupKey ?? null,
            data: row.data ?? null,
            channels: row.channels ?? null,
            organizationId: row.organizationId ?? null,
            createdAt: toIso(row.createdAt),
            readAt: toIso(row.readAt),
            actionedAt: toIso(row.actionedAt),
            dismissedAt: toIso(row.dismissedAt),
            expiresAt: toIso(row.expiresAt),
          })),
        })
      }
      if (preferences.length > 0) {
        sections.push({
          key: 'notification_preferences',
          records: preferences.map((row) => ({
            id: row.id,
            notificationTypeId: row.notificationTypeId,
            channel: row.channel,
            enabled: row.enabled,
            createdAt: toIso(row.createdAt),
            updatedAt: toIso(row.updatedAt),
          })),
        })
      }
      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return emptyEraseResult()
      }
      const userId = request.subject.id
      const run = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> =>
        deleteNotificationsForUser(ownerTx ?? em, request.scope, userId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
