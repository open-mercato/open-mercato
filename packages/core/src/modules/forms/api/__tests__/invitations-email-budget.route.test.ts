/** @jest-environment node */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockCommandBus = { execute: jest.fn() }
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const distributionId = '33333333-3333-4333-8333-333333333333'
const invitationId = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'commandBus' ? mockCommandBus : undefined),
    hasRegistration: (token: string) => token === 'commandBus',
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: organizationId,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    runAfterSuccess: jest.fn(async () => undefined),
  })),
}))

import { POST as createInvitations } from '../distributions/[distributionId]/invitations/route'
import { POST as sendInvitation } from '../distributions/[distributionId]/invitations/[invitationId]/send/route'

describe('forms invitation routes external email budget error propagation (#14952)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('propagates 429 status, body, and rate-limit headers from forms.invitation.create', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(
      new CrudHttpError(
        429,
        { error: 'Daily external recipient limit reached. Try again tomorrow.' },
        { headers: { 'Retry-After': '43200', 'X-RateLimit-Reset': '43200' } },
      ),
    )

    const res = await createInvitations(
      new Request(`http://localhost/api/forms/distributions/${distributionId}/invitations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recipients: [{ email: 'user@example.test', name: 'User' }] }),
      }),
    )

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('43200')
    expect(res.headers.get('X-RateLimit-Reset')).toBe('43200')
    await expect(res.json()).resolves.toEqual({
      error: 'Daily external recipient limit reached. Try again tomorrow.',
    })
  })

  it('propagates 429 status, body, and rate-limit headers from forms.invitation.send (resend)', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(
      new CrudHttpError(
        429,
        { error: 'Too many requests' },
        { headers: { 'Retry-After': '1800', 'X-RateLimit-Limit': '20', 'X-RateLimit-Remaining': '0' } },
      ),
    )

    const res = await sendInvitation(
      new Request(`http://localhost/api/forms/distributions/${distributionId}/invitations/${invitationId}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1800')
    expect(res.headers.get('X-RateLimit-Limit')).toBe('20')
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0')
    await expect(res.json()).resolves.toEqual({ error: 'Too many requests' })
  })

  it('propagates 503 when external email budget service is unavailable', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(
      new CrudHttpError(503, { error: 'Rate limit service unavailable' }),
    )

    const res = await sendInvitation(
      new Request(`http://localhost/api/forms/distributions/${distributionId}/invitations/${invitationId}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toEqual({ error: 'Rate limit service unavailable' })
  })
})
