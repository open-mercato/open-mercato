import { expect, test } from '@playwright/test'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  createAdminApiToken,
  createUserFixture,
  decodeJwtPayload,
  deleteUserFixture,
  enrollTotp,
  fetchJson,
  loginViaApi,
  verifyTotpChallenge,
} from './helpers/securityFixtures'

function configuredMaxAttempts(): number {
  const parsed = Number(process.env.OM_SECURITY_OTP_MAX_ATTEMPTS)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 5
}

test.describe('TC-SEC-027: Staff MFA recovery code normalization and attempt lockout (#13979)', () => {
  test('accepts normalized valid recovery code after malformed and wrong attempts, and blocks replay of the spent challenge', async ({ request }) => {
    test.skip(parseBooleanWithDefault(process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS, false), 'Requires MFA challenge enforcement.')

    const adminToken = await createAdminApiToken(request)
    const user = await createUserFixture(request, adminToken)
    try {
      const initialLogin = await loginViaApi(request, user.email, user.password)
      await enrollTotp(request, initialLogin.token)

      const generated = await fetchJson<{ recoveryCodes?: string[] }>(
        request,
        'POST',
        '/api/security/mfa/recovery-codes/regenerate',
        { token: initialLogin.token, data: {} },
      )
      expect(generated.status).toBe(200)
      const codes = generated.body.recoveryCodes ?? []
      expect(codes).toHaveLength(10)

      const pendingLogin = await loginViaApi(request, user.email, user.password)
      expect(pendingLogin.mfa_required).toBe(true)
      expect(pendingLogin.challenge_id).toBeTruthy()
      const pendingClaims = decodeJwtPayload(pendingLogin.token) as { mfa_challenge_id?: string }
      expect(pendingClaims.mfa_challenge_id).toBe(pendingLogin.challenge_id)

      const maxAttempts = configuredMaxAttempts()
      test.skip(maxAttempts < 3, 'Requires at least 3 allowed MFA attempts to exercise malformed, wrong, and valid control in one challenge.')

      const malformed = await fetchJson<{ error?: string; attemptsRemaining?: number }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: pendingLogin.token, data: { code: 'ab cd' } },
      )
      expect(malformed.status).toBe(401)
      expect(malformed.body.error).toContain('Invalid recovery code')
      expect(malformed.body.attemptsRemaining).toBe(maxAttempts - 1)

      const wrongHex = codes.includes('0123456789') ? '9876543210' : '0123456789'
      const validFormatWrong = await fetchJson<{ error?: string; attemptsRemaining?: number }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: pendingLogin.token, data: { code: wrongHex } },
      )
      expect(validFormatWrong.status).toBe(401)
      expect(validFormatWrong.body.error).toContain('Invalid recovery code')
      expect(validFormatWrong.body.attemptsRemaining).toBe(maxAttempts - 2)

      const firstCode = codes[0]
      const formattedFirstCode = ` ${firstCode.slice(0, 5)}-${firstCode.slice(5)} `.toLowerCase()
      const recovered = await fetchJson<{ ok?: boolean; token?: string; redirect?: string }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: pendingLogin.token, data: { code: formattedFirstCode } },
      )
      expect(recovered.status).toBe(200)
      expect(recovered.body.ok).toBe(true)
      expect(recovered.body.token).toBeTruthy()
      expect(recovered.body.redirect).toBe('/backend')

      const replayedChallenge = await fetchJson<{ error?: string; attemptsRemaining?: number }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: pendingLogin.token, data: { code: codes[1] } },
      )
      expect(replayedChallenge.status).toBe(410)
      expect(replayedChallenge.body.attemptsRemaining).toBe(0)

      const freshLogin = await loginViaApi(request, user.email, user.password)
      const secondCodeStillUnused = await fetchJson<{ ok?: boolean }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: freshLogin.token, data: { code: codes[1] } },
      )
      expect(secondCodeStillUnused.status).toBe(200)
      expect(secondCodeStillUnused.body.ok).toBe(true)
    } finally {
      await deleteUserFixture(request, adminToken, user.id)
    }
  })

  test('ends the challenge and locks recovery attempts after repeated wrong codes', async ({ request }) => {
    test.skip(parseBooleanWithDefault(process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS, false), 'Requires MFA challenge enforcement.')

    const adminToken = await createAdminApiToken(request)
    const user = await createUserFixture(request, adminToken)
    try {
      const initialLogin = await loginViaApi(request, user.email, user.password)
      const { secret } = await enrollTotp(request, initialLogin.token)

      const generated = await fetchJson<{ recoveryCodes?: string[] }>(
        request,
        'POST',
        '/api/security/mfa/recovery-codes/regenerate',
        { token: initialLogin.token, data: {} },
      )
      expect(generated.status).toBe(200)
      const codes = generated.body.recoveryCodes ?? []
      expect(codes).toHaveLength(10)

      const pendingLogin = await loginViaApi(request, user.email, user.password)
      expect(pendingLogin.mfa_required).toBe(true)
      const challengeId = pendingLogin.challenge_id as string
      expect(challengeId).toBeTruthy()

      const maxAttempts = configuredMaxAttempts()
      const wrongHex = codes.includes('0123456789') ? '9876543210' : '0123456789'
      const wrongPattern = ['ab cd', wrongHex, 'invalid-code', `${wrongHex.slice(0, 5)}-${wrongHex.slice(5)}`]
      const wrongInputs = Array.from({ length: maxAttempts }, (_, index) => wrongPattern[index % wrongPattern.length])

      for (let index = 0; index < wrongInputs.length; index += 1) {
        const attempt = await fetchJson<{ error?: string; attemptsRemaining?: number }>(
          request,
          'POST',
          '/api/security/mfa/recovery',
          { token: pendingLogin.token, data: { code: wrongInputs[index] } },
        )
        const expectedRemaining = wrongInputs.length - (index + 1)
        if (expectedRemaining > 0) {
          expect(attempt.status).toBe(401)
          expect(attempt.body.attemptsRemaining).toBe(expectedRemaining)
        } else {
          expect(attempt.status).toBe(410)
          expect(attempt.body.attemptsRemaining).toBe(0)
        }
      }

      const validOnEndedChallenge = await fetchJson<{ error?: string; attemptsRemaining?: number }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: pendingLogin.token, data: { code: codes[0] } },
      )
      expect(validOnEndedChallenge.status).toBe(410)
      expect(validOnEndedChallenge.body.attemptsRemaining).toBe(0)

      const totpOnEndedChallenge = await verifyTotpChallenge(request, pendingLogin.token, challengeId, secret)
      expect(totpOnEndedChallenge.status).toBe(400)

      const freshLoginWhileLocked = await loginViaApi(request, user.email, user.password)
      const lockedResponse = await fetchJson<{ error?: string; attemptsRemaining?: number }>(
        request,
        'POST',
        '/api/security/mfa/recovery',
        { token: freshLoginWhileLocked.token, data: { code: codes[0] } },
      )
      expect(lockedResponse.status).toBe(429)
      expect(lockedResponse.body.attemptsRemaining).toBe(0)
    } finally {
      await deleteUserFixture(request, adminToken, user.id)
    }
  })
})
