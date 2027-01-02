/** @jest-environment node */
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import {
  AUTH_RATE_LIMIT_CLIENT_COOKIE,
  createAuthRateLimitClientToken,
  resolveVerifiedRateLimitClient,
} from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'

const email = 'staff@example.test'
const emailHash = computeEmailHash(email)
const clientId = 'a'.repeat(32)

function resolveToken(token: string | null) {
  const request = new Request('http://localhost', { headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${token}` } })
  return resolveVerifiedRateLimitClient(request, emailHash)
}

describe('om_rl_client cookie', () => {
  it('keeps its client ID and the five accounts that signed in last', () => {
    let client = resolveToken(createAuthRateLimitClientToken(email, 'account-1'))
    const firstClientId = client?.clientId
    expect(client).toEqual({ clientId: expect.stringMatching(/^[a-f0-9]{32}$/), accountIds: ['account-1'] })
    for (const accountId of ['account-2', 'account-3', 'account-1', 'account-4', 'account-5', 'account-6']) {
      client = resolveToken(createAuthRateLimitClientToken(email, accountId, client))
    }
    expect(client).toEqual({
      clientId: firstClientId,
      accountIds: ['account-6', 'account-5', 'account-4', 'account-1', 'account-3'],
    })
  })

  it('accepts a cookie from before accounts were stored, without any account', () => {
    const legacyMac = hashAuthToken(`om_rl_client:v1:${clientId}:${emailHash}`)
    expect(resolveToken(`v1.${clientId}.${legacyMac}`)).toEqual({ clientId, accountIds: [] })
    expect(resolveToken(`v1.${clientId}.account-1.${legacyMac}`)).toBeNull()
    expect(resolveToken(`v2.${clientId}.account-1.${legacyMac}`)).toBeNull()
  })

  it('rejects a cookie with a changed account, client or address', () => {
    const token = createAuthRateLimitClientToken(email, 'account-1')!
    expect(resolveToken(token)).not.toBeNull()
    expect(resolveToken(token.replace('account-1', 'account-2'))).toBeNull()
    expect(resolveToken(token.replace('account-1', 'account-1_account-2'))).toBeNull()
    expect(resolveToken(token.replace(/^v2\.[a-f0-9]{32}/, `v2.${clientId}`))).toBeNull()
    expect(resolveToken(createAuthRateLimitClientToken('other@example.test', 'account-1'))).toBeNull()
  })
})
