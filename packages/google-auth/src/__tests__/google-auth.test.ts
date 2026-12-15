import {
  fetchGoogleUserInfo,
  GoogleHttpError,
  googleClientCredentialsSchema,
  googleUserCredentialsSchema,
  isInsufficientScope403,
  isRateLimit403,
  parseRetryAfterSeconds,
  parseScopes,
  RealGoogleOAuthClient,
} from '../index'

describe('@open-mercato/google-auth', () => {
  it('parses scopes with caller defaults', () => {
    expect(parseScopes(undefined, ['a', 'b'])).toEqual(['a', 'b'])
    expect(parseScopes('scope1, scope2 scope3', ['a'])).toEqual(['scope1', 'scope2', 'scope3'])
  })

  it('validates client and user credentials schemas', () => {
    expect(
      googleClientCredentialsSchema.parse({ clientId: 'cid', clientSecret: 'sec' }),
    ).toEqual({ clientId: 'cid', clientSecret: 'sec' })
    expect(
      googleUserCredentialsSchema.parse({
        accessToken: 'tok',
        email: 'user@example.com',
        extraFieldIgnored: true,
      }),
    ).toEqual({ accessToken: 'tok', email: 'user@example.com' })
  })

  it('classifies Google 403 rate limits and insufficient scope errors accurately', () => {
    expect(isRateLimit403('{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}')).toBe(true)
    expect(isRateLimit403('{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}')).toBe(true)
    expect(isRateLimit403('{"error":{"errors":[{"reason":"insufficientPermissions"}]}}')).toBe(false)

    expect(
      isInsufficientScope403('{"error":{"errors":[{"reason":"insufficientPermissions"}]}}'),
    ).toBe(true)
    expect(
      isInsufficientScope403('{"error":{"details":[{"reason":"ACCESS_TOKEN_SCOPE_INSUFFICIENT"}]}}'),
    ).toBe(true)
    expect(
      isInsufficientScope403('{"error":{"errors":[{"reason":"accessNotConfigured"}]}}'),
    ).toBe(false)
  })

  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfterSeconds('45')).toBe(45)
    expect(parseRetryAfterSeconds(null)).toBeUndefined()
    const future = new Date(Date.now() + 10_000).toUTCString()
    expect(parseRetryAfterSeconds(future)).toBeGreaterThanOrEqual(8)
  })

  it('fetches userinfo via injected transport and throws typed GoogleHttpError on failure', async () => {
    const okTransport = jest.fn(async () =>
      new Response(JSON.stringify({ email: 'rep@acme.com', name: 'Rep' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const info = await fetchGoogleUserInfo('tok', { transport: okTransport })
    expect(info.email).toBe('rep@acme.com')

    const failTransport = jest.fn(async () =>
      new Response('{"error":{"code":401}}', {
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'retry-after': '12' },
      }),
    )
    await expect(
      fetchGoogleUserInfo('tok', { transport: failTransport }),
    ).rejects.toMatchObject({
      name: 'GoogleHttpError',
      status: 401,
      code: 'google_userinfo_failed',
      body: '{"error":{"code":401}}',
    })
    try {
      await fetchGoogleUserInfo('tok', { transport: failTransport })
    } catch (err) {
      expect(err).toBeInstanceOf(GoogleHttpError)
    }
  })

  it('builds Google OAuth authorize URL with offline access and consent prompt', () => {
    const client = new RealGoogleOAuthClient()
    const url = new URL(
      client.buildAuthorizeUrl({
        clientId: 'cid',
        redirectUri: 'https://app.example.com/cb',
        state: 'st',
        scopes: ['https://www.googleapis.com/auth/calendar.events'],
      }),
    )
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/calendar.events')
  })
})
