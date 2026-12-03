/** @jest-environment node */
import { CrudHttpError } from '../errors'
import { crudHttpErrorResponse } from '../http-error-response'
import { EncryptionUnavailableError } from '../../encryption/encryptionUnavailableError'

const resolveTranslationsMock = jest.fn()

jest.mock('../../i18n/server', () => ({
  resolveTranslations: () => resolveTranslationsMock(),
}))

describe('crudHttpErrorResponse', () => {
  beforeEach(() => {
    resolveTranslationsMock.mockResolvedValue({
      translate: (key: string, fallback?: string) => (key === 'api.errors.serviceUnavailable' ? 'Service unavailable' : fallback ?? key),
    })
  })

  it('answers the status, the translated body and the Retry-After header of an encryption 503', async () => {
    const response = await crudHttpErrorResponse(new EncryptionUnavailableError({ retryAfterSeconds: 12 }))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('12')
    await expect(response.json()).resolves.toEqual({ error: 'Service unavailable', code: 'ENCRYPTION_UNAVAILABLE' })
  })

  it('keeps the raw body when translations cannot be resolved', async () => {
    resolveTranslationsMock.mockRejectedValue(new Error('no request scope'))
    const response = await crudHttpErrorResponse(new CrudHttpError(404, { error: 'not_found' }))
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'not_found' })
  })
})
