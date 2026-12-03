import { decryptIndexDocForSearch } from '@open-mercato/shared/lib/encryption/indexDoc'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { DecryptStatus, TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { CustomFieldKindMap } from '@open-mercato/shared/lib/custom-fields/kinds'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('query_index').child({ component: 'decrypt-for-tokens' })

/**
 * Decrypts an index document for token indexing. When no read key is available
 * (`EncryptionUnavailableError`, D37) the record is kept: the stored document is returned
 * unchanged, `status.readKeyAvailable` is set to `false` so the ciphertext guard indexes no
 * tokens from it, and the failure is logged and reported.
 */
export async function decryptIndexDocForTokens(
  entityType: string,
  doc: Record<string, unknown>,
  scope: { tenantId: string | null; organizationId: string | null },
  service: TenantDataEncryptionService | null,
  cache: Map<string | null, string | null>,
  status: DecryptStatus,
  kinds?: CustomFieldKindMap | null,
): Promise<Record<string, unknown>> {
  try {
    return await decryptIndexDocForSearch(entityType, doc, scope, service, cache, kinds ?? undefined, status)
  } catch (err) {
    if (!isEncryptionUnavailableError(err)) throw err
    status.readKeyAvailable = false
    logger.warn('No read key for an index document; indexing no search tokens for it', {
      entityType,
      tenantId: scope.tenantId,
    })
    reportTelemetryError(err, {
      module: 'query_index',
      code: 'query_index.decrypt_encryption_unavailable',
      attributes: { entityType },
    })
    return doc
  }
}
