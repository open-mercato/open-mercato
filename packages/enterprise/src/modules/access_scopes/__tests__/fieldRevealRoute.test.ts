/** @jest-environment node */

import { beforeEach, describe, expect, jest, test } from '@jest/globals'

const consume = jest.fn<(key: string, config: { points: number; keyPrefix: string }) => Promise<Record<string, unknown>>>()
const revealFieldMock = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', userId: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'rateLimiterService') return { consume }
      throw new Error(`[internal] unregistered ${key}`)
    },
    hasRegistration: (key: string) => key === 'rateLimiterService',
    registrations: { rateLimiterService: {} },
  }),
}))
jest.mock('../services/fieldReveal', () => ({ revealField: (...args: unknown[]) => revealFieldMock(...args) }))

import { POST } from '../api/fields/reveal/route'

const RECORD = '30000000-0000-4000-8000-000000000001'

function revealRequest() {
  return new Request('http://localhost/api/access_scopes/fields/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entityId: 'customers:customer_deal', recordId: RECORD, field: 'value_amount' }),
  })
}

beforeEach(() => {
  consume.mockReset()
  revealFieldMock.mockReset()
  revealFieldMock.mockResolvedValue({ ok: true, field: 'value_amount', value: '1250.00', revealRequiresAction: false })
})

describe('field reveal route rate limit', () => {
  test('counts each reveal per tenant and user and answers while under the limit', async () => {
    consume.mockResolvedValue({ allowed: true, remainingPoints: 29, msBeforeNext: 0 })
    const response = await POST(revealRequest())
    expect(response.status).toBe(200)
    expect(consume).toHaveBeenCalledWith('tenant-1:user-1', expect.objectContaining({ points: 30, keyPrefix: 'access-scopes-field-reveal' }))
    expect(revealFieldMock).toHaveBeenCalledTimes(1)
  })

  test('answers 429 over the limit without revealing anything', async () => {
    consume.mockResolvedValue({ allowed: false, remainingPoints: 0, msBeforeNext: 30_000 })
    const response = await POST(revealRequest())
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(revealFieldMock).not.toHaveBeenCalled()
  })
})
