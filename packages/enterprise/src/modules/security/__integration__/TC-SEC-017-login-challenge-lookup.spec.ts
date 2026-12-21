import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  createAdminApiToken,
  createUserFixture,
  deleteUserFixture,
  enrollTotp,
  fetchJson,
  generateNextTotpCode,
  loginViaApi,
  verifyTotpChallenge,
} from './helpers/securityFixtures'

type ChallengeLookup = {
  ok?: boolean
  challengeId?: string
  availableMethods?: Array<{ type: string }>
  error?: string
}

type RawResponse = { status: number; body: ChallengeLookup; setCookie: string }

async function fetchRaw(
  request: APIRequestContext,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  data?: unknown,
): Promise<RawResponse> {
  const response = await request.fetch(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    ...(data === undefined ? {} : { data }),
  })
  return {
    status: response.status(),
    body: await response.json() as ChallengeLookup,
    setCookie: response.headersArray().filter((header) => header.name.toLowerCase() === 'set-cookie').map((header) => header.value).join('\n'),
  }
}

async function createPendingLogin(request: APIRequestContext, adminToken: string, password: string) {
  const user = await createUserFixture(request, adminToken, { password })
  const firstLogin = await loginViaApi(request, user.email, password)
  const { secret } = await enrollTotp(request, firstLogin.token)
  const pendingLogin = await loginViaApi(request, user.email, password) as { mfa_required?: boolean; challenge_id?: string; token: string }
  expect(pendingLogin.mfa_required).toBe(true)
  return { userId: user.id, secret, token: pendingLogin.token, challengeId: pendingLogin.challenge_id as string }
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

  test('refuses malformed or missing challenge IDs on lookup and verify without upgrading the session', async ({ request }) => {
    const adminToken = await createAdminApiToken(request)
    const password = `Valid1!${randomUUID()}`
    const userIds: string[] = []

    try {
      const owner = await createPendingLogin(request, adminToken, password)
      userIds.push(owner.userId)
      const stranger = await createPendingLogin(request, adminToken, password)
      userIds.push(stranger.userId)

      for (const query of ['', '?challengeId=', '?challengeId=not-a-uuid']) {
        const lookup = await fetchRaw(request, 'GET', `/api/security/mfa/challenge${query}`, owner.token)
        expect(lookup.status, `lookup ${query}`).toBe(400)
        expect(lookup.body.error).toBe('Invalid query parameters.')
        expect(lookup.setCookie).not.toContain('auth_token=')
      }

      const missingId = await fetchRaw(request, 'POST', '/api/security/mfa/verify', owner.token, {
        methodType: 'totp',
        payload: { code: generateNextTotpCode(owner.secret) },
      })
      expect(missingId.status).toBe(400)
      expect(missingId.body.error).toBe('challengeId and methodType are required.')
      expect(missingId.setCookie).not.toContain('auth_token=')

      const malformedId = await fetchRaw(request, 'POST', '/api/security/mfa/verify', owner.token, {
        challengeId: 'not-a-uuid',
        methodType: 'totp',
        payload: { code: generateNextTotpCode(owner.secret) },
      })
      expect(malformedId.status).toBe(400)
      expect(malformedId.body.error).toBe('Invalid payload.')
      expect(malformedId.setCookie).not.toContain('auth_token=')

      const foreignLookup = await fetchRaw(
        request, 'GET', `/api/security/mfa/challenge?challengeId=${encodeURIComponent(owner.challengeId)}`, stranger.token,
      )
      expect(foreignLookup.status).toBe(404)
      const foreignVerify = await verifyTotpChallenge(request, stranger.token, owner.challengeId, stranger.secret)
      expect(foreignVerify.status).toBe(404)

      const paddedVerify = await fetchRaw(request, 'POST', '/api/security/mfa/verify', owner.token, {
        challengeId: ` ${owner.challengeId} `,
        methodType: 'totp',
        payload: { code: generateNextTotpCode(owner.secret) },
      })
      expect(paddedVerify.status).toBe(200)
      expect(paddedVerify.body).toMatchObject({ ok: true, redirect: '/backend' })
      expect(paddedVerify.setCookie).toContain('auth_token=')
    } finally {
      for (const userId of userIds) {
        await deleteUserFixture(request, adminToken, userId)
      }
    }
  })
})
