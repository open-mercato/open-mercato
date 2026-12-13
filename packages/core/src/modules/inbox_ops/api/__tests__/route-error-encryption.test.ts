/** @jest-environment node */
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { handleRouteError, UnauthorizedError } from '../routeHelpers'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

describe('inbox_ops handleRouteError', () => {
  it('answers a missing tenant key with 503, its code and Retry-After instead of a 500', async () => {
    const response = await handleRouteError(new EncryptionUnavailableError({ retryAfterSeconds: 9 }), 'accept action')
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('9')
    await expect(response.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
  })

  it('keeps the 401 and the generic 500 for other failures', async () => {
    expect((await handleRouteError(new UnauthorizedError(), 'x')).status).toBe(401)
    const failed = await handleRouteError(new Error('boom'), 'accept action')
    expect(failed.status).toBe(500)
    await expect(failed.json()).resolves.toEqual({ error: 'Failed to accept action' })
  })
})
