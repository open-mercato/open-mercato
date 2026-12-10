import type { EntityManager } from '@mikro-orm/postgresql'
import { decryptIndexDocForSearch } from '@open-mercato/shared/lib/encryption/indexDoc'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { KyselyPolicyExecutor } from '@open-mercato/shared/lib/encryption/policyMemo'
import type { DecryptStatus, TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { CustomFieldKindMap } from '@open-mercato/shared/lib/custom-fields/kinds'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveCiphertextGuard } from './search-tokens'

const logger = createLogger('query_index').child({ component: 'decrypt-for-tokens' })

export type TokenDecryptStatus = DecryptStatus & {
  encryptionUnavailable?: boolean
}

/**
 * Decrypts an index document for token indexing. When no read key is available
 * (`EncryptionUnavailableError`, D37) the record is kept: the stored document is returned
 * unchanged, `status.readKeyAvailable` is set to `false` so the ciphertext guard indexes no
 * tokens from it, `status.encryptionUnavailable` is set so a caller can count the record, and the
 * failure is logged and reported.
 */
export async function decryptIndexDocForTokens(
  entityType: string,
  doc: Record<string, unknown>,
  scope: { tenantId: string | null; organizationId: string | null; em?: EntityManager; trx?: KyselyPolicyExecutor },
  service: TenantDataEncryptionService | null,
  cache: Map<string | null, string | null>,
  status: TokenDecryptStatus,
  kinds?: CustomFieldKindMap | null,
  options?: { throwOnEncryptionUnavailable?: boolean },
): Promise<Record<string, unknown>> {
  try {
    return await decryptIndexDocForSearch(entityType, doc, scope, service, cache, kinds ?? undefined, status)
  } catch (err) {
    if (!isEncryptionUnavailableError(err)) throw err
    status.readKeyAvailable = false
    status.encryptionUnavailable = true
    logger.warn('No read key for an index document; indexing no search tokens for it', {
      entityType,
      tenantId: scope.tenantId,
    })
    try {
      reportTelemetryError(err, {
        module: 'query_index',
        code: 'query_index.decrypt_encryption_unavailable',
        attributes: { entityType },
      })
    } catch {
      // Telemetry failures must not disrupt error handling.
    }
    if (options?.throwOnEncryptionUnavailable) throw err
    return doc
  }
}

export type TokenDocDecryptor = {
  decryptDoc: (
    entityType: string,
    doc: Record<string, unknown>,
    scope: { organizationId: string | null; tenantId: string | null; em?: EntityManager; trx?: KyselyPolicyExecutor },
  ) => Promise<Record<string, unknown>>
  ciphertextGuard: () => boolean
  keyUnavailableCount: () => number
}

/**
 * The `decryptDoc` / `ciphertextGuard` pair the index rebuild CLI hands to `upsertIndexBatch`.
 * A record whose read key is unavailable is kept with no search tokens and counted, so the CLI can
 * report it in its summary and carry on with the other records.
 */
export function createTokenDocDecryptor(
  encryption: TenantDataEncryptionService | null,
  dekKeyCache: Map<string | null, string | null> = new Map(),
  options?: { throwOnEncryptionUnavailable?: boolean },
): TokenDocDecryptor {
  let lastStatus: TokenDecryptStatus | undefined
  let keyUnavailable = 0
  return {
    async decryptDoc(entityType, doc, scope) {
      const tenantId = scope.tenantId ?? null
      if (dekKeyCache.get(tenantId) === null) dekKeyCache.delete(tenantId)
      const status: TokenDecryptStatus = {}
      lastStatus = status
      const decrypted = await decryptIndexDocForTokens(
        entityType,
        doc,
        {
          tenantId,
          organizationId: scope.organizationId ?? null,
          ...(scope.em ? { em: scope.em } : {}),
          ...(scope.trx ? { trx: scope.trx } : {}),
        },
        encryption,
        dekKeyCache,
        status,
        undefined,
        options,
      )
      if (status.encryptionUnavailable) keyUnavailable += 1
      return decrypted
    },
    ciphertextGuard: () => resolveCiphertextGuard(encryption, lastStatus),
    keyUnavailableCount: () => keyUnavailable,
  }
}
