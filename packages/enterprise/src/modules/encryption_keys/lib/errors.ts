import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export type EnterpriseKmsErrorCode =
  | 'enterprise_required'
  | 'binding_missing'
  | 'binding_mismatch'
  | 'maintenance_fenced'
  | 'epoch_mismatch'
  | 'scope_not_registered'
  | 'scope_not_provisionable'
  | 'envelope_missing'
  | 'envelope_corrupted'
  | 'context_mismatch'
  | 'kek_not_allowed'
  | 'wrap_failed'
  | 'unwrap_failed'
  | 'invalid_dek'
  | 'checkpoint_conflict'
  | 'custody_unverified'
  | 'unavailable'
  | 'closed'

/** Sanitized Enterprise KMS error. Never echoes plaintext DEKs, wrapped blobs, tokens, or raw SDK error bodies. */
export class EnterpriseKmsError extends Error {
  readonly code: EnterpriseKmsErrorCode

  constructor(code: EnterpriseKmsErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message)
    this.name = 'EnterpriseKmsError'
    this.code = code
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true })
    }
  }
}

export function isEnterpriseKmsError(error: unknown): error is EnterpriseKmsError {
  return error instanceof EnterpriseKmsError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'EnterpriseKmsError')
}

export function requireEnterpriseKmsEnabled(env: Record<string, string | undefined> = process.env): void {
  if (!parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    throw new EnterpriseKmsError(
      'enterprise_required',
      '[internal] Enterprise cloud KMS requires Enterprise activation (OM_ENABLE_ENTERPRISE_MODULES=true).',
    )
  }
}
