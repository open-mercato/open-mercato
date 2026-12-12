import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from './aes'
import { EncryptionUnavailableError } from './encryptionUnavailableError'
import { resolveEncryptionRetryAfterSeconds } from './kms'

/** @internal Map rejected encrypted writes at the HTTP boundary. */
export function resolveEncryptionWriteHttpError(error: unknown, method: string | undefined): EncryptionUnavailableError | null {
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') return null
  if (!(error instanceof TenantDataEncryptionError) || error.code !== TenantDataEncryptionErrorCode.WRONG_KEY) return null
  return new EncryptionUnavailableError({ cause: error, retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
}
