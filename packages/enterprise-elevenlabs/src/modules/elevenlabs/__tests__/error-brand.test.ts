import { ElevenLabsApiError, isElevenLabsApiError } from '../lib/client'
import { ElevenLabsNotConfiguredError, isElevenLabsNotConfiguredError } from '../lib/credentials'
import { ElevenLabsRunnerError, isElevenLabsRunnerError } from '../lib/runtime-runner'

function copyFromAnotherModuleInstance<T extends Error>(error: T): Error {
  const foreign = new Error(error.message)
  for (const key of Reflect.ownKeys(error)) {
    Object.defineProperty(foreign, key, Object.getOwnPropertyDescriptor(error, key) as PropertyDescriptor)
  }
  return foreign
}

describe('ElevenLabs error detection across module instances', () => {
  it('recognises an API error created by another copy of the client module', () => {
    const original = new ElevenLabsApiError({ code: 'unauthorized', status: 401, message: 'rejected' })
    const foreign = copyFromAnotherModuleInstance(original)
    expect(foreign instanceof ElevenLabsApiError).toBe(false)
    expect(isElevenLabsApiError(foreign)).toBe(true)
    expect(isElevenLabsApiError(original)).toBe(true)
  })

  it('recognises a not-configured error created by another copy of the credentials module', () => {
    const foreign = copyFromAnotherModuleInstance(new ElevenLabsNotConfiguredError())
    expect(foreign instanceof ElevenLabsNotConfiguredError).toBe(false)
    expect(isElevenLabsNotConfiguredError(foreign)).toBe(true)
  })

  it('recognises a runner error created by the bootstrap-registered copy of the runner', () => {
    const foreign = copyFromAnotherModuleInstance(new ElevenLabsRunnerError('binding_not_found'))
    expect(foreign instanceof ElevenLabsRunnerError).toBe(false)
    expect(isElevenLabsRunnerError(foreign)).toBe(true)
  })

  it('does not treat unrelated errors as ElevenLabs errors', () => {
    const lookalike = Object.assign(new Error('x'), { name: 'ElevenLabsApiError', code: 'unauthorized' })
    expect(isElevenLabsApiError(lookalike)).toBe(false)
    expect(isElevenLabsApiError(null)).toBe(false)
    expect(isElevenLabsNotConfiguredError(new Error('x'))).toBe(false)
  })
})
