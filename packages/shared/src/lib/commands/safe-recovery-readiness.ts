import { isCrudHttpError } from '../crud/errors'
import { isEncryptionUnavailableError } from '../encryption/encryptionUnavailableError'
import { SafeCommandPreconditionError } from './safe-recovery-contract'

export function recoveryReadinessError(error: unknown): Error {
  if (isCrudHttpError(error)) return error
  if (isEncryptionUnavailableError(error)) return new SafeCommandPreconditionError('key_unavailable')
  const record = error && typeof error === 'object' ? error as { code?: unknown; cause?: { code?: unknown }; name?: unknown } : null
  const code = record?.code ?? record?.cause?.code
  if (code === '42P01' || code === '42703' || record?.name === 'ZodError') return new SafeCommandPreconditionError('schema_unready')
  return new SafeCommandPreconditionError('ledger_unavailable')
}

export async function beforeRecoveryAuthority<T>(read: () => Promise<T>): Promise<T> {
  try { return await read() } catch (error) { throw recoveryReadinessError(error) }
}
