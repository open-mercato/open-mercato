import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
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
import { UserDevice } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SAFE_DEVICE_FIELDS = [
  'id',
  'tenantId',
  'organizationId',
  'userId',
  'deviceId',
  'platform',
  'clientAppVersion',
  'osVersion',
  'locale',
  'pushProvider',
  'pushTokenUpdatedAt',
  'lastSeenAt',
  'createdAt',
  'updatedAt',
  'deletedAt',
] as const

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

function buildDeviceWhere(scope: PrivacyScope, userId: string): FilterQuery<UserDevice> {
  if (!scope.organizationId) {
    return { userId, tenantId: scope.tenantId }
  }
  return {
    userId,
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

async function loadUserDevices(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<UserDevice[]> {
  return runWithSealedReadsKept(
    () =>
      findWithDecryption(
        em,
        UserDevice,
        buildDeviceWhere(scope, userId),
        { fields: [...SAFE_DEVICE_FIELDS], orderBy: { createdAt: 'asc', id: 'asc' } },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      ),
    { driverOutage: true },
  )
}

export async function deleteUserDevicesForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !userId || !UUID_RE.test(userId)) {
    return emptyEraseResult()
  }

  const rows = await loadUserDevices(em, scope, userId)
  if (rows.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = rows.map((row) => ({
    entityType: 'devices:user_device',
    recordId: row.id,
    organizationId: row.organizationId ?? null,
  }))

  if (!opts?.dryRun) {
    await em.nativeDelete(UserDevice, {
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
      { table: 'user_devices', action: 'delete', count: rows.length },
    ],
  }
}

export function createDevicesPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const rows = await loadUserDevices(em, request.scope, request.subject.id)
      return {
        sections: rows.length > 0 ? [{ key: 'user_devices', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const rows = await loadUserDevices(em, request.scope, request.subject.id)
      if (rows.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'user_devices',
            records: rows.map((row) => ({
              id: row.id,
              deviceId: row.deviceId,
              platform: row.platform,
              clientAppVersion: row.clientAppVersion ?? null,
              osVersion: row.osVersion ?? null,
              locale: row.locale ?? null,
              pushProvider: row.pushProvider ?? null,
              organizationId: row.organizationId ?? null,
              pushTokenUpdatedAt: toIso(row.pushTokenUpdatedAt),
              lastSeenAt: toIso(row.lastSeenAt),
              createdAt: toIso(row.createdAt),
              updatedAt: toIso(row.updatedAt),
              deletedAt: toIso(row.deletedAt),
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
        deleteUserDevicesForUser(ownerTx ?? em, request.scope, userId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
