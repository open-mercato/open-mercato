/** @jest-environment node */
jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(),
  resetAuthRateLimit: jest.fn(),
  customerLoginRateLimitConfig: {},
  customerLoginIpRateLimitConfig: {},
}))

import { mfaRequiredResponseSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { openApi as loginOpenApi } from '../login'
import { openApi as magicLinkVerifyOpenApi } from '../magic-link/verify'
import { openApi as invitationAcceptOpenApi } from '../invitations/accept'

const mfaPayload = {
  ok: true,
  mfa_required: true,
  mfa_step: 'challenge',
  challenge_id: 'challenge-1',
  available_methods: [{ type: 'totp', label: 'Authenticator app', icon: 'smartphone' }],
  redirect: '/acme/portal/login/mfa',
}

function responseSchemaFor(doc: typeof loginOpenApi, status: number) {
  const responses = doc.methods?.POST?.responses ?? []
  return responses.find((entry) => entry.status === status)?.schema
}

describe('customer_accounts sign-in routes OpenAPI mfa_required branch', () => {
  it('validates the documented mfa_required payload shape', () => {
    expect(mfaRequiredResponseSchema.safeParse(mfaPayload).success).toBe(true)
    expect(mfaRequiredResponseSchema.safeParse({ ...mfaPayload, mfa_step: 'enroll', available_methods: [] }).success).toBe(true)
    expect(mfaRequiredResponseSchema.safeParse({ ...mfaPayload, mfa_step: 'other' }).success).toBe(false)
    expect(mfaRequiredResponseSchema.safeParse({ ...mfaPayload, mfa_required: false }).success).toBe(false)
  })

  it.each([
    ['login', loginOpenApi, 200],
    ['magic-link verify', magicLinkVerifyOpenApi, 200],
    ['invitation accept', invitationAcceptOpenApi, 200],
  ])('%s documents the mfa_required response', (_name, doc, status) => {
    const schema = responseSchemaFor(doc, status)
    expect(schema).toBeDefined()
    expect(schema!.safeParse(mfaPayload).success).toBe(true)
  })

  it('documents the 503 second-factor-unavailable error on all three routes', () => {
    for (const doc of [loginOpenApi, magicLinkVerifyOpenApi, invitationAcceptOpenApi]) {
      const errors = doc.methods?.POST?.errors ?? []
      expect(errors.some((entry) => entry.status === 503)).toBe(true)
    }
  })
})
