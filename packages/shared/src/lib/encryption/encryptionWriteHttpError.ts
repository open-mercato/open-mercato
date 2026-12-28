import { isCommandWriteRecoveryError } from '../commands/operation-recovery'
import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from './aes'
import { EncryptionUnavailableError, isEncryptionUnavailableError } from './encryptionUnavailableError'
import { resolveEncryptionRetryAfterSeconds } from './kms'

/** @internal Map rejected encrypted writes at the HTTP boundary. */
export function resolveEncryptionWriteHttpError(error: unknown, method: string | undefined): EncryptionUnavailableError | null {
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') return null
  const recoveryError = isCommandWriteRecoveryError(error) ? error : null
  const writeError = recoveryError ? recoveryError.cause : error
  if (recoveryError && isEncryptionUnavailableError(writeError)) {
    const httpError = new EncryptionUnavailableError({ cause: recoveryError })
    httpError.headers = writeError.headers
    return httpError
  }
  if (!(writeError instanceof TenantDataEncryptionError) || writeError.code !== TenantDataEncryptionErrorCode.WRONG_KEY) return null
  return new EncryptionUnavailableError({ cause: error, retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
}
