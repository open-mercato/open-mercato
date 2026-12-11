import {
  resetEncryptionUnavailablePolicyWarningForTests,
  resolveEncryptionUnavailablePolicy,
} from '../toggles'
import {
  ENCRYPTION_UNAVAILABLE_CODE,
  EncryptionUnavailableError,
  isEncryptionUnavailableError,
} from '../encryptionUnavailableError'
import { CrudHttpError, isCrudHttpError } from '../../crud/errors'

const warn = jest.fn()

jest.mock('../../logger', () => ({
  createLogger: () => ({ child: () => ({ warn: (...args: unknown[]) => warn(...args) }) }),
}))

describe('resolveEncryptionUnavailablePolicy', () => {
  const original = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY

  beforeEach(() => {
    warn.mockClear()
    resetEncryptionUnavailablePolicyWarningForTests()
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  })

  afterAll(() => {
    if (original === undefined) delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    else process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = original
  })

  it('defaults to reject when unset or blank', () => {
    expect(resolveEncryptionUnavailablePolicy()).toBe('reject')
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = '   '
    expect(resolveEncryptionUnavailablePolicy()).toBe('reject')
    expect(warn).not.toHaveBeenCalled()
  })

  it('accepts reject and plaintext case-insensitively', () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'PlainText'
    expect(resolveEncryptionUnavailablePolicy()).toBe('plaintext')
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = ' reject '
    expect(resolveEncryptionUnavailablePolicy()).toBe('reject')
    expect(warn).not.toHaveBeenCalled()
  })

  it('falls back to reject on an invalid value and warns exactly once per process', () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'allow'
    expect(resolveEncryptionUnavailablePolicy()).toBe('reject')
    expect(resolveEncryptionUnavailablePolicy()).toBe('reject')
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'other'
    expect(resolveEncryptionUnavailablePolicy()).toBe('reject')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('EncryptionUnavailableError', () => {
  it('is a 503 CrudHttpError with the shipped body shape', () => {
    const err = new EncryptionUnavailableError()
    expect(err).toBeInstanceOf(CrudHttpError)
    expect(isCrudHttpError(err)).toBe(true)
    expect(err.status).toBe(503)
    expect(err.body).toEqual({ error: 'api.errors.serviceUnavailable', code: ENCRYPTION_UNAVAILABLE_CODE })
    expect(err.code).toBe('ENCRYPTION_UNAVAILABLE')
    expect(err.headers).toBeUndefined()
  })

  it('sets Retry-After only for a positive retry hint and keeps the cause', () => {
    const cause = new Error('vault down')
    const err = new EncryptionUnavailableError({ retryAfterSeconds: 29.2, cause })
    expect(err.headers).toEqual({ 'Retry-After': '30' })
    expect(err.cause).toBe(cause)
    expect(new EncryptionUnavailableError({ retryAfterSeconds: 0 }).headers).toBeUndefined()
    expect(new EncryptionUnavailableError({ retryAfterSeconds: null }).headers).toBeUndefined()
  })

  it('is recognised across bundle copies by its status and code', () => {
    expect(isEncryptionUnavailableError(new EncryptionUnavailableError())).toBe(true)
    expect(
      isEncryptionUnavailableError(new CrudHttpError(503, { error: 'x', code: ENCRYPTION_UNAVAILABLE_CODE })),
    ).toBe(true)
    expect(isEncryptionUnavailableError(new CrudHttpError(503, { error: 'x' }))).toBe(false)
    expect(isEncryptionUnavailableError(new Error('x'))).toBe(false)
  })
})

describe('CrudHttpError headers', () => {
  it('keeps headers from the options bag and omits empty ones', () => {
    expect(new CrudHttpError(429, { error: 'slow' }, { headers: { 'Retry-After': '5' } }).headers).toEqual({
      'Retry-After': '5',
    })
    expect(new CrudHttpError(400, 'bad', { headers: {} }).headers).toBeUndefined()
    expect(new CrudHttpError(400, 'bad').headers).toBeUndefined()
  })
})
