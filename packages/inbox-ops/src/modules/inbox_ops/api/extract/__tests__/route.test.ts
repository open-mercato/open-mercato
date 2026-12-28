/** @jest-environment node */

import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polish from '../../../i18n/pl.json'
import { POST } from '../route'

const mockGuard = jest.fn()
const mockCheckRateLimit = jest.fn()

jest.mock('../../routeHelpers', () => ({
  resolveRequestContext: async () => ({
    tenantId: 'tenant', organizationId: 'organization', userId: 'user',
    container: { resolve: () => undefined },
  }),
}))
jest.mock('../../../lib/errorTranslate', () => ({
  resolveErrorTranslate: async () => createFallbackTranslator(polish),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: () => mockGuard(),
}))
jest.mock('../../../lib/rateLimiter', () => ({
  checkRateLimit: () => mockCheckRateLimit(),
}))
jest.mock('../../../lib/extractionDispatch', () => ({ dispatchExtraction: jest.fn() }))

function extract(body: unknown) {
  return POST(new Request('http://localhost/api/inbox_ops/extract', {
    method: 'POST',
    body: JSON.stringify(body),
  }))
}

describe('Inbox extraction validation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGuard.mockResolvedValue({ ok: true })
  })

  it.each([
    { source: 'email' },
    { note: 'x'.repeat(16_385) },
    Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i), i])),
  ])('translates metadata errors before mutation and quota checks (%#)', async (metadata) => {
    const response = await extract({ text: 'Example', metadata })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: `metadata: ${polish['inbox_ops.errors.invalidMetadata']}`,
    })
    expect(mockGuard).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('translates a quota refusal and preserves its retry interval', async () => {
    mockCheckRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 37 })
    const response = await extract({ text: 'Example' })
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('37')
    await expect(response.json()).resolves.toEqual({ error: polish['inbox_ops.errors.rateLimitExceeded'] })
  })
})
