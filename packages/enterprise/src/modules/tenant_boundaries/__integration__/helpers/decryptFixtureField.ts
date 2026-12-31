import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { buildEncryptionAad, decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'

const kms = createKmsService()

export async function decryptFixtureField(
  value: unknown,
  tenantId: string,
  entityId: string,
  field: string,
): Promise<string | null> {
  if (typeof value !== 'string') return value == null ? null : String(value)
  if (!isEncryptedPayloadShape(value)) return value
  const dek = await kms.getTenantDek(tenantId)
  if (!dek?.key) return value
  const aad = buildEncryptionAad({ keyId: tenantId, entityId, field })
  return decryptWithAesGcm(value, dek.key, { aad }) ?? decryptWithAesGcm(value, dek.key) ?? value
}
