import { CommandWriteRecoveryError } from '../../commands/operation-recovery'
import { isCrudHttpError } from '../../crud/errors'
import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '../aes'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { resolveEncryptionWriteHttpError } from '../encryptionWriteHttpError'

jest.mock('../kms', () => ({ resolveEncryptionRetryAfterSeconds: () => 30 }))

function recoveryError(cause: unknown): CommandWriteRecoveryError {
  return new CommandWriteRecoveryError({
    operationId: 'test-operation',
    commandId: 'test.command',
    mode: 'execute',
    stage: 'persist_log',
    cause,
  })
}

describe('resolveEncryptionWriteHttpError', () => {
  const unavailable = new EncryptionUnavailableError({ retryAfterSeconds: 12 })
  const unavailableWithoutRetry = new EncryptionUnavailableError()
  const wrongKey = new TenantDataEncryptionError(TenantDataEncryptionErrorCode.WRONG_KEY, 'Test key mismatch')

  it.each([
    ['unavailable with Retry-After', unavailable, '12'],
    ['unavailable without Retry-After', unavailableWithoutRetry, null],
    ['wrong key', wrongKey, '30'],
  ] as const)('maps a post-commit %s error to the existing HTTP response', (_label, cause, retryAfter) => {
    const original = recoveryError(cause)
    const httpError = resolveEncryptionWriteHttpError(original, 'POST')

    expect(isCrudHttpError(httpError)).toBe(true)
    expect(httpError?.status).toBe(503)
    expect(httpError?.body).toEqual({ error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' })
    expect(new Headers(httpError?.headers).get('Retry-After')).toBe(retryAfter)
    expect(httpError?.cause).toBe(original)
    expect(original.cause).toBe(cause)
  })

  it('keeps the existing mapping for a pre-commit wrong-key error', () => {
    const httpError = resolveEncryptionWriteHttpError(wrongKey, 'PATCH')

    expect(httpError?.status).toBe(503)
    expect(new Headers(httpError?.headers).get('Retry-After')).toBe('30')
    expect(httpError?.cause).toBe(wrongKey)
  })

  it('leaves a pre-commit unavailable error for the normal CRUD HTTP handler', () => {
    expect(resolveEncryptionWriteHttpError(unavailable, 'PUT')).toBeNull()
    expect(isCrudHttpError(unavailable)).toBe(true)
  })

  it('leaves an unrelated recovery failure and an unrelated wrapper for normal error handling', () => {
    expect(resolveEncryptionWriteHttpError(recoveryError(new Error('Test failure')), 'DELETE')).toBeNull()
    expect(resolveEncryptionWriteHttpError(new Error('Test wrapper', { cause: wrongKey }), 'POST')).toBeNull()
  })

  it('leaves a wrapped wrong-key error on a read untouched', () => {
    expect(resolveEncryptionWriteHttpError(recoveryError(wrongKey), 'GET')).toBeNull()
  })
})
