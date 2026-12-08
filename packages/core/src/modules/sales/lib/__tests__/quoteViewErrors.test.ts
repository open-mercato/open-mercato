/** @jest-environment node */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { quoteViewCrudErrorJson, quoteViewEncryptionUnavailableResponse } from '../quoteViewRoutes'
import { quoteViewStaffErrorResponse } from '../quoteViewStaffAccess'

const translate = (key: string, fallback?: string) =>
  key === 'api.errors.serviceUnavailable' ? 'Service temporarily unavailable.' : fallback ?? key

describe('quote view error responses', () => {
  test('a typed error keeps its status and headers, gets no-store and a translated message', async () => {
    const response = quoteViewCrudErrorJson(new EncryptionUnavailableError({ retryAfterSeconds: 30 }), translate)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'Service temporarily unavailable.', code: 'ENCRYPTION_UNAVAILABLE' })
  })

  test('only an encryption outage is passed through on the public routes', () => {
    expect(quoteViewEncryptionUnavailableResponse(new CrudHttpError(409, { error: 'conflict' }), translate, 'code')).toBeNull()
    expect(quoteViewEncryptionUnavailableResponse(new Error('boom'), translate, 'code')).toBeNull()
    expect(quoteViewEncryptionUnavailableResponse(new EncryptionUnavailableError(), translate, 'code')?.status).toBe(503)
  })

  test('the staff error response translates the message and keeps Retry-After', async () => {
    const response = quoteViewStaffErrorResponse(new EncryptionUnavailableError({ retryAfterSeconds: 5 }), translate, 'code')
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ error: 'Service temporarily unavailable.' }))
  })
})
