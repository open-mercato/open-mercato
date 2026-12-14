import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '@open-mercato/shared/lib/encryption/aes'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

export function isKmsUnavailableError(error: unknown): boolean {
  if (isEncryptionUnavailableError(error)) return true
  return error instanceof TenantDataEncryptionError && error.code === TenantDataEncryptionErrorCode.KMS_UNAVAILABLE
}
