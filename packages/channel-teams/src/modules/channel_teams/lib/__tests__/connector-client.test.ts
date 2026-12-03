import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetBotAuthCacheForTests } from '../bot-auth'
import { ConnectorError, mapConnectorResponseError, parseRetryAfterMs, sendActivity } from '../connector-client'
import { readFakeTeamsLog, TEAMS_FAKE_CONNECTOR_ENV } from '../fake-connector'

const credentials = {
  appId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientSecret: 'super-secret-value',
  entraTenantId: '11111111-2222-3333-4444-555555555555',
}
const base = { credentials, scope: { tenantId: 't1', organizationId: 'o1' }, serviceUrl: 'https://smba.trafficmanager.net/emea/', conversationId: 'a:1/x?y', activity: { type: 'message', text: 'hi' } }

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

describe('parseRetryAfterMs', () => {
  it.each([
    ['5', 5000],
    ['0', 0],
    ['999999', 3600000],
    [null, null],
    ['', null],
    ['soon', null],
    ['-3', null],
  ])('%s -> %s', (value, expected) => {
    expect(parseRetryAfterMs(value as string | null)).toBe(expected)
  })

  it('parses HTTP-dates relative to now and clamps past dates to 0', () => {
    const now = Date.parse('2026-12-02T10:00:00Z')
    expect(parseRetryAfterMs('Wed, 02 Dec 2026 10:00:30 GMT', now)).toBe(30000)
    expect(parseRetryAfterMs('Wed, 02 Dec 2026 09:00:00 GMT', now)).toBe(0)
  })
})

describe('mapConnectorResponseError', () => {
  it.each([
    [403, { error: { code: 'MessageWritesBlocked' } }, 'blocked', 'message_writes_blocked'],
    [403, { error: { code: 'Forbidden', innerHttpError: { subCode: 'MessageWritesBlocked' } } }, 'blocked', 'message_writes_blocked'],
    [403, { error: { code: 'BotNotInConversationRoster' } }, 'blocked', 'message_writes_blocked'],
    [403, { error: { code: 'Forbidden' } }, 'permanent', 'forbidden'],
    [404, { error: { code: 'ConversationNotFound' } }, 'blocked', 'conversation_not_found'],
    [429, {}, 'retryable', 'throttled'],
    [412, {}, 'retryable', 'throttled'],
    [500, {}, 'retryable', 'server_error'],
    [502, {}, 'retryable', 'server_error'],
    [503, {}, 'retryable', 'server_error'],
    [504, {}, 'retryable', 'server_error'],
    [401, {}, 'permanent', 'unauthorized'],
    [413, { error: { code: 'MessageSizeTooBig' } }, 'permanent', 'payload_too_large'],
    [400, { error: { code: 'BadArgument' } }, 'permanent', 'client_error'],
    [302, {}, 'permanent', 'redirect'],
  ])('HTTP %s %j -> %s/%s', async (status, body, category, reason) => {
    const error = await mapConnectorResponseError(json(status, body))
    expect(error).toMatchObject({ status, category, reason })
  })

  it('carries Retry-After on retryable errors', async () => {
    const error = await mapConnectorResponseError(json(429, {}, { 'Retry-After': '7' }))
    expect(error.retryAfterMs).toBe(7000)
  })

  it('tolerates non-JSON bodies', async () => {
    const error = await mapConnectorResponseError(new Response('<html>bad gateway</html>', { status: 502 }))
    expect(error).toMatchObject({ category: 'retryable', code: null })
  })
})

describe('sendActivity', () => {
  let fetchMock: jest.SpyInstance
  beforeEach(() => {
    resetBotAuthCacheForTests()
    delete process.env[TEAMS_FAKE_CONNECTOR_ENV]
    fetchMock = jest.spyOn(globalThis, 'fetch')
  })
  afterEach(() => jest.restoreAllMocks())

  it('acquires a token and posts the activity to the encoded conversation path without following redirects', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(json(201, { id: 'act-1' }))
    await expect(sendActivity(base)).resolves.toEqual({ activityId: 'act-1' })
    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toBe('https://smba.trafficmanager.net/emea/v3/conversations/a%3A1%2Fx%3Fy/activities')
    expect(init.headers.Authorization).toBe('Bearer tok')
    expect(init.redirect).toBe('manual')
    expect(JSON.parse(init.body)).toEqual(base.activity)
  })

  it('refuses a serviceUrl outside the allowlist before any network call', async () => {
    await expect(sendActivity({ ...base, serviceUrl: 'https://evil.example/' })).rejects.toMatchObject({
      category: 'permanent',
      reason: 'invalid_service_url',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('maps token failures: bad credentials permanent, outage retryable', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { error: 'invalid_client' }))
    await expect(sendActivity(base)).rejects.toMatchObject({ category: 'permanent', reason: 'auth_failed', status: 401 })
    resetBotAuthCacheForTests()
    fetchMock.mockResolvedValueOnce(json(503, {}))
    await expect(sendActivity(base)).rejects.toMatchObject({ category: 'retryable', reason: 'auth_failed', status: 503 })
  })

  it('maps network failures to retryable', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'tok', expires_in: 3600 })).mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(sendActivity(base)).rejects.toMatchObject({ category: 'retryable', reason: 'network', status: 0 })
  })

  it('drops the cached token on 401 so the next send re-authenticates', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { access_token: 'tok-1', expires_in: 3600 }))
      .mockResolvedValueOnce(json(401, {}))
      .mockResolvedValueOnce(json(200, { access_token: 'tok-2', expires_in: 3600 }))
      .mockResolvedValueOnce(json(200, { id: 'act-2' }))
    await expect(sendActivity(base)).rejects.toBeInstanceOf(ConnectorError)
    await expect(sendActivity(base)).resolves.toEqual({ activityId: 'act-2' })
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer tok-2')
  })

  it('surfaces 403 MessageWritesBlocked as blocked', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(json(403, { error: { code: 'MessageWritesBlocked' } }))
    await expect(sendActivity(base)).rejects.toMatchObject({ category: 'blocked' })
  })
})

describe('sendActivity in fake mode', () => {
  let dir: string
  const originalNodeEnv = process.env.NODE_ENV
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-fake-'))
    process.env.QUEUE_BASE_DIR = dir
    process.env[TEAMS_FAKE_CONNECTOR_ENV] = '1'
  })
  afterEach(() => {
    delete process.env[TEAMS_FAKE_CONNECTOR_ENV]
    delete process.env.QUEUE_BASE_DIR
    process.env.NODE_ENV = originalNodeEnv
    fs.rmSync(dir, { recursive: true, force: true })
    jest.restoreAllMocks()
  })

  it('records the activity without any network call', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch')
    const result = await sendActivity({ ...base, conversationId: 'conv-ok' })
    expect(result.activityId).toMatch(/^fake-activity-/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readFakeTeamsLog()).toEqual([expect.objectContaining({ conversationId: 'conv-ok', status: 200, activity: base.activity })])
  })

  it('drives blocked and throttle-once branches through the real mapping', async () => {
    await expect(sendActivity({ ...base, conversationId: 'fake-blocked-1' })).rejects.toMatchObject({ category: 'blocked' })
    await expect(sendActivity({ ...base, conversationId: 'fake-throttle-once-1' })).rejects.toMatchObject({
      category: 'retryable',
      retryAfterMs: 1000,
    })
    await expect(sendActivity({ ...base, conversationId: 'fake-throttle-once-1' })).resolves.toMatchObject({ activityId: expect.any(String) })
  })

  it('still enforces the serviceUrl allowlist', async () => {
    await expect(sendActivity({ ...base, serviceUrl: 'https://evil.example/' })).rejects.toMatchObject({ reason: 'invalid_service_url' })
    expect(readFakeTeamsLog()).toEqual([])
  })

  it('is gated by the flag alone, so the production-mode integration runner records instead of sending', async () => {
    process.env.NODE_ENV = 'production'
    const fetchMock = jest.spyOn(globalThis, 'fetch')
    await expect(sendActivity({ ...base, conversationId: 'conv-prod' })).resolves.toMatchObject({ activityId: expect.any(String) })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readFakeTeamsLog()).toEqual([expect.objectContaining({ conversationId: 'conv-prod' })])
  })

  it('uses the real network path without the flag', async () => {
    delete process.env[TEAMS_FAKE_CONNECTOR_ENV]
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    resetBotAuthCacheForTests()
    await expect(sendActivity({ ...base, conversationId: 'conv-real' })).rejects.toMatchObject({ reason: 'auth_failed' })
    expect(fetchMock).toHaveBeenCalled()
    expect(readFakeTeamsLog()).toEqual([])
  })
})
