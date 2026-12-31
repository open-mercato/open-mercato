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
import { ApiKey } from '../data/entities'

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

function buildSessionKeyWhere(scope: PrivacyScope, userId: string): FilterQuery<ApiKey> {
  if (!scope.organizationId) {
    return { sessionUserId: userId, tenantId: scope.tenantId }
  }
  return {
    sessionUserId: userId,
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

async function loadSessionApiKeys(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<ApiKey[]> {
  return findWithDecryption(
    em,
    ApiKey,
    buildSessionKeyWhere(scope, userId),
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
}

export async function deleteSessionApiKeysForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean; lockIdsBeforeDelete?: (ids: readonly string[]) => Promise<void> },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !userId || !UUID_RE.test(userId)) {
    return emptyEraseResult()
  }

  const rows = await loadSessionApiKeys(em, scope, userId)
  if (rows.length === 0) {
    return emptyEraseResult()
  }

  const rowIds = rows.map((row) => row.id)
  const deletedRefs: PrivacyRecordRef[] = rows.map((row) => ({
    entityType: 'api_keys:api_key',
    recordId: row.id,
    organizationId: row.organizationId ?? null,
  }))

  if (!opts?.dryRun) {
    if (opts?.lockIdsBeforeDelete) {
      await opts.lockIdsBeforeDelete(rowIds)
    }
    await em.nativeDelete(ApiKey, {
<<<<<<< HEAD
      id: { $in: rows.map((row) => row.id) },
      sessionUserId: userId,
=======
      id: { $in: rowIds },
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))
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
      { table: 'api_keys', action: 'delete', count: rows.length },
    ],
  }
}

export function createApiKeysPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const rows = await loadSessionApiKeys(em, request.scope, request.subject.id)
      return {
        sections: rows.length > 0 ? [{ key: 'api_keys', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const rows = await loadSessionApiKeys(em, request.scope, request.subject.id)
      if (rows.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'api_keys',
            records: rows.map((row) => ({
              id: row.id,
              name: row.name,
              description: row.description ?? null,
              organizationId: row.organizationId ?? null,
              lastUsedAt: toIso(row.lastUsedAt),
              expiresAt: toIso(row.expiresAt),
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
        deleteSessionApiKeysForUser(ownerTx ?? em, request.scope, userId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
