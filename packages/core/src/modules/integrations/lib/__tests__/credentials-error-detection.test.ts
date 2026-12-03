/** @jest-environment node */

import {
  CredentialsEncryptionUnavailableError,
  isCredentialsEncryptionUnavailableError,
  isCredentialsSealedWhileDisabledError,
  isCredentialsUndecryptableError,
  type CredentialsEncryptionUnavailableReason,
} from '../credentials-service'

type CredentialsServiceModule = typeof import('../credentials-service')

function loadSecondModuleCopy(): CredentialsServiceModule {
  let copy: CredentialsServiceModule | undefined
  jest.isolateModules(() => {
    copy = jest.requireActual<CredentialsServiceModule>('../credentials-service')
  })
  if (!copy) throw new Error('[internal] second module copy did not load')
  return copy
}

describe('credentials encryption error detection across bundled module copies', () => {
  const secondCopy = loadSecondModuleCopy()

  it('loads a distinct class, as a production bundle with several chunk copies does', () => {
    const foreign = new secondCopy.CredentialsEncryptionUnavailableError('tenant-1', 'no-dek')
    expect(secondCopy.CredentialsEncryptionUnavailableError).not.toBe(CredentialsEncryptionUnavailableError)
    expect(foreign instanceof CredentialsEncryptionUnavailableError).toBe(false)
  })

  it.each<[CredentialsEncryptionUnavailableReason, boolean, boolean]>([
    ['no-dek', false, false],
    ['undecryptable', true, false],
    ['sealed-while-disabled', false, true],
  ])('recognises a %s error thrown by the other copy', (reason, undecryptable, sealedWhileDisabled) => {
    const foreign = new secondCopy.CredentialsEncryptionUnavailableError('tenant-1', reason)
    expect(isCredentialsEncryptionUnavailableError(foreign)).toBe(true)
    expect(isCredentialsUndecryptableError(foreign)).toBe(undecryptable)
    expect(isCredentialsSealedWhileDisabledError(foreign)).toBe(sealedWhileDisabled)
  })

  it('still recognises its own class', () => {
    const own = new CredentialsEncryptionUnavailableError('tenant-1', 'undecryptable')
    expect(isCredentialsEncryptionUnavailableError(own)).toBe(true)
    expect(isCredentialsUndecryptableError(own)).toBe(true)
  })

  it('rejects errors whose code or reason do not match', () => {
    const wrongCode = Object.assign(new Error('other'), { code: 'SOMETHING_ELSE', reason: 'no-dek' })
    const unknownReason = Object.assign(new Error('other'), { code: 'CREDENTIALS_ENCRYPTION_UNAVAILABLE', reason: 'toString' })
    const missingReason = Object.assign(new Error('other'), { code: 'CREDENTIALS_ENCRYPTION_UNAVAILABLE' })
    const plainObject = { code: 'CREDENTIALS_ENCRYPTION_UNAVAILABLE', reason: 'no-dek' }
    for (const candidate of [wrongCode, unknownReason, missingReason, plainObject, null, undefined, 'no-dek']) {
      expect(isCredentialsEncryptionUnavailableError(candidate)).toBe(false)
    }
  })
})
