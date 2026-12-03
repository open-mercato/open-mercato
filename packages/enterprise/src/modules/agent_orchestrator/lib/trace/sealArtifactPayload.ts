import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

export type ArtifactSealingService = {
  encryptEntityPayload(
    entityId: string,
    payload: Record<string, unknown>,
    tenantId: string | null | undefined,
    organizationId?: string | null,
  ): Promise<Record<string, unknown>>
}

export type ArtifactSealRef = { entityId: string; field: string }

export type ArtifactSealScope = { tenantId: string; organizationId: string }

/**
 * Wrap `plaintext` as `{ [ref.field]: plaintext }` for upload to object storage.
 *
 * When the operator turned tenant data encryption off (`TENANT_DATA_ENCRYPTION`
 * false), the wrapper is returned as plaintext, consistent with how every other
 * encrypted column is stored in that mode. When encryption is on, the wrapper
 * is encrypted under the tenant DEK and returned only if the field came back as
 * an AES-GCM envelope; otherwise `null`. `TenantDataEncryptionService` passes
 * the payload through unchanged when no map covers the entity or no key is
 * available under the `plaintext` policy, and refuses with
 * `EncryptionUnavailableError` under `reject`; with encryption on, neither
 * payload is ever uploaded and callers skip the upload on `null`.
 */
export async function sealArtifactPayload(
  service: ArtifactSealingService | null,
  scope: ArtifactSealScope,
  ref: ArtifactSealRef,
  plaintext: string,
): Promise<Record<string, unknown> | null> {
  if (!isTenantDataEncryptionEnabled()) return { [ref.field]: plaintext }
  if (!service || typeof service.encryptEntityPayload !== 'function') return null
  let sealed: Record<string, unknown> | null
  try {
    sealed = await service.encryptEntityPayload(
      ref.entityId,
      { [ref.field]: plaintext },
      scope.tenantId,
      scope.organizationId,
    )
  } catch (err) {
    if (isEncryptionUnavailableError(err)) return null
    throw err
  }
  const value = sealed?.[ref.field]
  if (value === plaintext || !isEncryptedPayloadShape(value)) return null
  return sealed
}
