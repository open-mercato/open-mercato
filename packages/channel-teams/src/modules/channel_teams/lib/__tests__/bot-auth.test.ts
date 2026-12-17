import {
  BOT_FRAMEWORK_SCOPE,
  BotAuthError,
  buildTokenEndpoint,
  getBotAccessToken,
  invalidateBotAccessToken,
  resetBotAuthCacheForTests,
  TOKEN_EXPIRY_SKEW_MS,
  TOKEN_FAILURE_BACKOFF_MS,
} from '../bot-auth'

const TENANT = '11111111-2222-3333-4444-555555555555'
const credentials = { appId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientSecret: 'super-secret-value', entraTenantId: TENANT }
const scope = { tenantId: 't1', organizationId: 'o1' }

function tokenResponse(token: string, expiresIn = 3600): Response {
  return new Response(JSON.stringify({ token_type: 'Bearer', access_token: token, expires_in: expiresIn }), { status: 200 })
}

describe('bot-auth', () => {
  let fetchMock: jest.SpyInstance
  let now: number

  beforeEach(() => {
    resetBotAuthCacheForTests()
    now = 1_700_000_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    fetchMock = jest.spyOn(globalThis, 'fetch')
  })
  afterEach(() => jest.restoreAllMocks())

  it('posts client credentials with the Bot Framework scope to the tenant-specific endpoint', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse('tok-1'))
    await expect(getBotAccessToken(credentials, scope)).resolves.toBe('tok-1')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`)
    const body = new URLSearchParams(String(init.body))
    expect(body.get('grant_type')).toBe('client_credentials')
    expect(body.get('client_id')).toBe(credentials.appId)
    expect(body.get('client_secret')).toBe(credentials.clientSecret)
    expect(body.get('scope')).toBe(BOT_FRAMEWORK_SCOPE)
    expect(BOT_FRAMEWORK_SCOPE).toBe('https://api.botframework.com/.default')
    expect(init.redirect).toBe('manual')
  })

  it('rejects a non-GUID tenant so it cannot alter the token URL', () => {
    expect(() => buildTokenEndpoint('evil.com/x')).toThrow(BotAuthError)
  })

  it('reuses the cached token until expiry minus skew, then refreshes', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse('tok-1', 3600)).mockResolvedValueOnce(tokenResponse('tok-2', 3600))
    await getBotAccessToken(credentials, scope)
    now += 3600 * 1000 - TOKEN_EXPIRY_SKEW_MS - 1
    await expect(getBotAccessToken(credentials, scope)).resolves.toBe('tok-1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    now += 2
    await expect(getBotAccessToken(credentials, scope)).resolves.toBe('tok-2')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not cache a token whose lifetime is shorter than the skew', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse('short', 60)).mockResolvedValueOnce(tokenResponse('short-2', 60))
    await getBotAccessToken(credentials, scope)
    await expect(getBotAccessToken(credentials, scope)).resolves.toBe('short-2')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keys the cache by scope, app and secret', async () => {
    fetchMock.mockImplementation(async () => tokenResponse(`tok-${fetchMock.mock.calls.length}`))
    await getBotAccessToken(credentials, scope)
    await getBotAccessToken(credentials, { tenantId: 't2', organizationId: 'o1' })
    await getBotAccessToken({ ...credentials, clientSecret: 'rotated' }, scope)
    await getBotAccessToken(credentials, scope)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('shares one in-flight request between concurrent callers', async () => {
    let release: (value: Response) => void = () => {}
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { release = resolve }))
    const calls = [getBotAccessToken(credentials, scope), getBotAccessToken(credentials, scope), getBotAccessToken(credentials, scope)]
    release(tokenResponse('shared'))
    await expect(Promise.all(calls)).resolves.toEqual(['shared', 'shared', 'shared'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('maps 400/401 to invalid_credentials without leaking the secret, and backs off briefly', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret super-secret-value' }), { status: 401 }),
    )
    const error = await getBotAccessToken(credentials, scope).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BotAuthError)
    expect(error).toMatchObject({ status: 401, kind: 'invalid_credentials', code: 'invalid_client AADSTS7000215' })
    expect(JSON.stringify(error)).not.toContain('super-secret-value')
    expect((error as Error).message).not.toContain('super-secret-value')

    await expect(getBotAccessToken(credentials, scope)).rejects.toBe(error)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    now += TOKEN_FAILURE_BACKOFF_MS + 1
    await expect(getBotAccessToken(credentials, scope)).rejects.toBeInstanceOf(BotAuthError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('maps 5xx, network errors and malformed bodies to transient', async () => {
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 503 }))
    await expect(getBotAccessToken(credentials, scope)).rejects.toMatchObject({ status: 503, kind: 'transient' })
    now += TOKEN_FAILURE_BACKOFF_MS + 1
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(getBotAccessToken(credentials, scope)).rejects.toMatchObject({ status: 0, kind: 'transient', code: 'network' })
    now += TOKEN_FAILURE_BACKOFF_MS + 1
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: '' }), { status: 200 }))
    await expect(getBotAccessToken(credentials, scope)).rejects.toMatchObject({ kind: 'transient', code: 'malformed_response' })
  })

  it('invalidateBotAccessToken forces a refresh', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse('tok-1')).mockResolvedValueOnce(tokenResponse('tok-2'))
    await getBotAccessToken(credentials, scope)
    invalidateBotAccessToken(credentials, scope)
    await expect(getBotAccessToken(credentials, scope)).resolves.toBe('tok-2')
  })
})
