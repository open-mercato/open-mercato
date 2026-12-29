/** @jest-environment node */
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { mapAttachmentError } from '../api/attachment-helpers'
import { mapDistributionError, mapSubmissionError } from '../api/runtime-helpers'
import { FormCompilationError } from '../services/form-version-compiler'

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

  it.each([
    ['mapSubmissionError', mapSubmissionError],
    ['mapDistributionError', mapDistributionError],
    ['mapAttachmentError', mapAttachmentError],
  ] as const)('%s maps FormCompilationError to 422 INVALID_FORM_SCHEMA (#13930)', async (_name, map) => {
    const response = await map(
      new FormCompilationError(
        'INVALID_SCHEMA_SHAPE',
        'Unsupported JSON Schema keyword "patternProperties" at "properties.a.patternProperties".',
        ['properties', 'a', 'patternProperties'],
      ),
    )
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      error: 'INVALID_FORM_SCHEMA',
      code: 'INVALID_SCHEMA_SHAPE',
    })
  })
})
