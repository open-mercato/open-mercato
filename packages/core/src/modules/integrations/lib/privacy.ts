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
import { IntegrationCredentials } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SAFE_CREDENTIAL_METADATA_FIELDS = [
  'id',
  'integrationId',
  'organizationId',
  'tenantId',
  'userId',
  'credentialKey',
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

function buildUserCredentialsWhere(scope: PrivacyScope, userId: string): FilterQuery<IntegrationCredentials> {
  // Always match explicit userId (never NULL tenant-wide credentials) and include soft-deleted rows.
  return {
    tenantId: scope.tenantId,
    userId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

async function loadUserCredentialsMetadata(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<IntegrationCredentials[]> {
  return runWithSealedReadsKept(
    () =>
      findWithDecryption(
        em,
        IntegrationCredentials,
        buildUserCredentialsWhere(scope, userId),
        { fields: [...SAFE_CREDENTIAL_METADATA_FIELDS], orderBy: { createdAt: 'asc', id: 'asc' } },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      ),
    { driverOutage: true },
  )
}

export async function deleteIntegrationCredentialsForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !userId || !UUID_RE.test(userId)) {
    return emptyEraseResult()
  }

  const rows = await loadUserCredentialsMetadata(em, scope, userId)
  if (rows.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = rows.map((row) => ({
    entityType: 'integrations:integration_credentials',
    recordId: row.id,
    organizationId: row.organizationId ?? null,
  }))

  if (!opts?.dryRun) {
    await em.nativeDelete(IntegrationCredentials, {
      id: { $in: rows.map((row) => row.id) },
      tenantId: scope.tenantId,
      userId,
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
      { table: 'integration_credentials', action: 'delete', count: rows.length },
    ],
  }
}

export function createIntegrationsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const rows = await loadUserCredentialsMetadata(em, request.scope, request.subject.id)
      return {
        sections: rows.length > 0 ? [{ key: 'integration_credentials', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const rows = await loadUserCredentialsMetadata(em, request.scope, request.subject.id)
      if (rows.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'integration_credentials',
            records: rows.map((row) => ({
              id: row.id,
              integrationId: row.integrationId,
              organizationId: row.organizationId ?? null,
              credentialKey: row.credentialKey ?? null,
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
        deleteIntegrationCredentialsForUser(ownerTx ?? em, request.scope, userId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
