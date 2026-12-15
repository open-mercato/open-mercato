import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createAdminApiToken,
  createUserFixture,
  deleteUserFixture,
  enrollTotp,
  fetchJson,
  loginViaApi,
  verifyTotpChallenge,
} from './helpers/securityFixtures'

type ChallengeLookup = {
  ok?: boolean
  challengeId?: string
  availableMethods?: Array<{ type: string }>
  error?: string
}

test.describe('TC-SEC-017: pending login challenge lookup used by redirect login paths (#7530)', () => {
  test('describes the outstanding challenge only for the MFA-pending token that owns it', async ({ request }) => {
    const adminToken = await createAdminApiToken(request)
    const password = `Valid1!${randomUUID()}`
    let userId: string | null = null

    try {
      const user = await createUserFixture(request, adminToken, { password })
      userId = user.id
      const firstLogin = await loginViaApi(request, user.email, password)
      const { secret } = await enrollTotp(request, firstLogin.token)

      const pendingLogin = await loginViaApi(request, user.email, password) as { mfa_required?: boolean; challenge_id?: string; token: string }
      expect(pendingLogin.mfa_required).toBe(true)
      const challengeId = pendingLogin.challenge_id as string
      expect(typeof challengeId).toBe('string')

      const lookup = await fetchJson<ChallengeLookup>(
        request, 'GET', `/api/security/mfa/challenge?challengeId=${encodeURIComponent(challengeId)}`,
        { token: pendingLogin.token },
      )
      expect(lookup.status).toBe(200)
      expect(lookup.body.challengeId).toBe(challengeId)
      expect(lookup.body.availableMethods?.map((method) => method.type)).toContain('totp')

      const fullTokenLookup = await fetchJson<ChallengeLookup>(
        request, 'GET', `/api/security/mfa/challenge?challengeId=${encodeURIComponent(challengeId)}`,
        { token: firstLogin.token },
      )
      expect(fullTokenLookup.status).toBe(403)

      const unknownLookup = await fetchJson<ChallengeLookup>(
        request, 'GET', `/api/security/mfa/challenge?challengeId=${randomUUID()}`,
        { token: pendingLogin.token },
      )
      expect(unknownLookup.status).toBe(404)

      const pendingOnOtherRoute = await request.fetch('/api/auth/profile', {
        headers: { authorization: `Bearer ${pendingLogin.token}` },
      })
      expect(pendingOnOtherRoute.status()).toBe(401)

      const verified = await verifyTotpChallenge(request, pendingLogin.token, challengeId, secret)
      expect(verified.status).toBe(200)
      expect(typeof verified.body.token).toBe('string')

      const consumedLookup = await fetchJson<ChallengeLookup>(
        request, 'GET', `/api/security/mfa/challenge?challengeId=${encodeURIComponent(challengeId)}`,
        { token: pendingLogin.token },
      )
      expect(consumedLookup.status).toBe(400)
    } finally {
      await deleteUserFixture(request, adminToken, userId)
    }
  })
})
