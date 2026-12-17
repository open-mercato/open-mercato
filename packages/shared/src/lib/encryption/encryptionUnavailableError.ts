import { CrudHttpError, isCrudHttpError } from '../crud/errors'

export const ENCRYPTION_UNAVAILABLE_CODE = 'ENCRYPTION_UNAVAILABLE'
export const ENCRYPTION_UNAVAILABLE_ERROR_KEY = 'api.errors.serviceUnavailable'

export type EncryptionUnavailableErrorOptions = {
  cause?: unknown
  retryAfterSeconds?: number | null
}

export class EncryptionUnavailableError extends CrudHttpError {
  readonly code = ENCRYPTION_UNAVAILABLE_CODE

  constructor(options: EncryptionUnavailableErrorOptions = {}) {
    const retryAfter = options.retryAfterSeconds
    const headers =
      typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0
        ? { 'Retry-After': String(Math.ceil(retryAfter)) }
        : undefined
    super(
      503,
      { error: ENCRYPTION_UNAVAILABLE_ERROR_KEY, code: ENCRYPTION_UNAVAILABLE_CODE },
      { ...('cause' in options ? { cause: options.cause } : {}), ...(headers ? { headers } : {}) },
    )
    this.name = 'EncryptionUnavailableError'
  }
}

export function isEncryptionUnavailableError(err: unknown): err is EncryptionUnavailableError {
  if (err instanceof EncryptionUnavailableError) return true
  return isCrudHttpError(err) && err.status === 503 && err.body?.code === ENCRYPTION_UNAVAILABLE_CODE
}
