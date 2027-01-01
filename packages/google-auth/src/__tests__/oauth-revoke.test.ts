/** @jest-environment node */

import { GoogleHttpError } from '../errors'
import {
  GOOGLE_OAUTH_REVOKE_URL,
  RealGoogleOAuthClient,
  revokeGoogleToken,
} from '../oauth'

describe('Google OAuth token revocation', () => {
  it('posts form-urlencoded token to Google revoke endpoint and succeeds on 200', async () => {
    const calls: Array<{ input: string | URL | Request; init?: RequestInit }> = []
    const transport = async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ input, init })
      return new Response('', { status: 200 })
    }

    await expect(
      revokeGoogleToken({ token: 'refresh-token-123', transport }),
    ).resolves.toBeUndefined()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.input).toBe(GOOGLE_OAUTH_REVOKE_URL)
    expect(calls[0]?.init?.method).toBe('POST')
    expect(calls[0]?.init?.body).toBe('token=refresh-token-123')
    expect(calls[0]?.init?.redirect).toBe('manual')
  })

  it('treats 400 invalid_token as idempotent success', async () => {
    const transport = async () =>
      new Response(JSON.stringify({ error: 'invalid_token' }), { status: 400 })
    await expect(
      revokeGoogleToken({ token: 'already-revoked', transport }),
    ).resolves.toBeUndefined()
  })

  it('no-ops on blank token without making a network call', async () => {
    const transport = jest.fn()
    await revokeGoogleToken({ token: '   ', transport })
    expect(transport).not.toHaveBeenCalled()
  })

  it('throws sanitized GoogleHttpError without leaking the token on 5xx responses', async () => {
    const secretToken = 'secret-refresh-token-xyz'
    const transport = async () =>
      new Response('<html>internal server error</html>', { status: 503, statusText: 'Service Unavailable' })

    const err = await new RealGoogleOAuthClient()
      .revokeToken({ token: secretToken, transport })
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(GoogleHttpError)
    expect((err as GoogleHttpError).status).toBe(503)
    expect((err as GoogleHttpError).message).not.toContain(secretToken)
    expect((err as GoogleHttpError).body).not.toContain(secretToken)
  })
})
