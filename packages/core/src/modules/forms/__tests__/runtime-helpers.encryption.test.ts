/** @jest-environment node */
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { mapDistributionError, mapSubmissionError } from '../api/runtime-helpers'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

describe('forms error mappers', () => {
  it.each([
    ['mapSubmissionError', mapSubmissionError],
    ['mapDistributionError', mapDistributionError],
  ] as const)('%s answers a missing tenant key with 503 and Retry-After', async (_name, map) => {
    const response = await map(new EncryptionUnavailableError({ retryAfterSeconds: 4 }))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('4')
    await expect(response.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
  })

  it('keeps the generic 500 for an unknown failure', async () => {
    const response = await mapSubmissionError(new Error('boom'))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toMatchObject({ error: 'INTERNAL_ERROR' })
  })
})
