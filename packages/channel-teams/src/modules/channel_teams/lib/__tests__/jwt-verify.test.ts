import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exportJWK, generateKeyPair, SignJWT, base64url, type CryptoKey, type JWTPayload } from 'jose'
import {
  BOT_FRAMEWORK_ISSUER,
  BOT_FRAMEWORK_OPENID_METADATA_URL,
  InboundAuthError,
  MAX_AUTHORIZATION_HEADER_LENGTH,
  TEAMS_FAKE_CONNECTOR_ENV,
  TEAMS_TEST_JWKS_PATH_ENV,
  createBotFrameworkJwksFetcher,
  createBotJwksCache,
  resolveBotJwksFetcher,
  resolveTestJwksPath,
  verifyBotFrameworkRequest,
  type BotFrameworkJwk,
  type BotJwksCache,
  type VerifyBotRequestInput,
} from '../jwt-verify'
import { createTestBotKey, getDefaultTestBotJwks, signFakeBotToken } from './fake-bot-token'

const APP_ID = '11111111-2222-3333-4444-555555555555'
const TENANT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const SERVICE_URL = 'https://smba.trafficmanager.net/emea/'
const NOW_MS = Date.UTC(2026, 11, 2, 12, 0, 0)
const nowSec = Math.floor(NOW_MS / 1000)

type KeyPair = { privateKey: CryptoKey; publicJwk: BotFrameworkJwk }

async function makeKey(kid: string, endorsements: string[] | null = ['msteams'], alg = 'RS256'): Promise<KeyPair> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true })
  const publicJwk = { ...(await exportJWK(publicKey)), kid, use: 'sig', ...(endorsements ? { endorsements } : {}) }
  return { privateKey, publicJwk }
}

let primary: KeyPair

beforeAll(async () => {
  primary = await makeKey('key-1')
})

type TokenOptions = {
  key?: KeyPair
  kid?: string
  alg?: string
  claims?: JWTPayload
  omit?: string[]
}

async function sign(options: TokenOptions = {}): Promise<string> {
  const key = options.key ?? primary
  const payload: JWTPayload = {
    iss: BOT_FRAMEWORK_ISSUER,
    aud: APP_ID,
    nbf: nowSec - 60,
    exp: nowSec + 3600,
    serviceurl: SERVICE_URL,
    ...options.claims,
  }
  for (const claim of options.omit ?? []) delete payload[claim]
  return new SignJWT(payload)
    .setProtectedHeader({ alg: options.alg ?? 'RS256', kid: options.kid ?? key.publicJwk.kid, typ: 'JWT' })
    .sign(key.privateKey)
}

function staticCache(keys: BotFrameworkJwk[]): BotJwksCache {
  const byKid = new Map(keys.map((key) => [key.kid, key]))
  return { getKey: async (kid) => byKid.get(kid) ?? null }
}

function input(authorization: string | null | undefined, overrides: Partial<VerifyBotRequestInput> = {}): VerifyBotRequestInput {
  return { authorization, appId: APP_ID, entraTenantId: TENANT_ID, serviceUrl: SERVICE_URL, channelId: 'msteams', ...overrides }
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  )
  expect(error).toBeInstanceOf(InboundAuthError)
  expect((error as InboundAuthError).code).toBe(code)
  expect((error as InboundAuthError).status).toBe(401)
}

const deps = (keys?: BotFrameworkJwk[]) => ({ jwks: staticCache(keys ?? [primary.publicJwk]), now: () => NOW_MS })

describe('verifyBotFrameworkRequest', () => {
  it('accepts a valid Bot Connector token', async () => {
    const token = await sign()
    const result = await verifyBotFrameworkRequest(input(`Bearer ${token}`), deps())
    expect(result).toMatchObject({ appId: APP_ID, serviceUrl: SERVICE_URL, channelId: 'msteams', keyId: 'key-1' })
    expect(result.claims.iss).toBe(BOT_FRAMEWORK_ISSUER)
  })

  it('accepts a camelCase serviceUrl claim and a matching tid', async () => {
    const token = await sign({ omit: ['serviceurl'], claims: { serviceUrl: SERVICE_URL, tid: TENANT_ID.toUpperCase() } })
    await expect(verifyBotFrameworkRequest(input(`Bearer ${token}`), deps())).resolves.toBeTruthy()
  })

  it('tolerates clock skew within 5 minutes', async () => {
    const token = await sign({ claims: { exp: nowSec - 240, nbf: nowSec + 240 } })
    await expect(verifyBotFrameworkRequest(input(`Bearer ${token}`), deps())).resolves.toBeTruthy()
  })

  it.each([
    [undefined, 'missing_header'],
    [null, 'missing_header'],
    ['', 'missing_header'],
    ['Basic dXNlcjpwYXNz', 'invalid_scheme'],
    ['Bearer', 'invalid_scheme'],
    ['Bearer not-a-jwt', 'malformed_token'],
    ['Bearer a.b.c', 'malformed_token'],
  ])('rejects header %p with %s', async (header, code) => {
    await expectCode(verifyBotFrameworkRequest(input(header), deps()), code)
  })

  it('rejects an oversized authorization header before parsing', async () => {
    const huge = `Bearer ${'a'.repeat(MAX_AUTHORIZATION_HEADER_LENGTH)}.b.c`
    const jwks = { getKey: jest.fn() }
    await expectCode(verifyBotFrameworkRequest(input(huge), { jwks, now: () => NOW_MS }), 'token_too_large')
    expect(jwks.getKey).not.toHaveBeenCalled()
  })

  it('fails closed when app id or tenant is not configured', async () => {
    const token = await sign()
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`, { appId: '' }), deps()), 'not_configured')
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`, { entraTenantId: '' }), deps()), 'not_configured')
  })

  it('rejects a non-msteams channel', async () => {
    const token = await sign()
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`, { channelId: 'webchat' }), deps()), 'channel_not_allowed')
  })

  it('rejects alg none without touching the key store', async () => {
    const header = base64url.encode(JSON.stringify({ alg: 'none', kid: 'key-1', typ: 'JWT' }))
    const body = base64url.encode(JSON.stringify({ iss: BOT_FRAMEWORK_ISSUER, aud: APP_ID, exp: nowSec + 600, serviceurl: SERVICE_URL }))
    const jwks = { getKey: jest.fn() }
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${header}.${body}.`), { jwks, now: () => NOW_MS }), 'malformed_token')
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${header}.${body}.c2ln`), { jwks, now: () => NOW_MS }), 'unsupported_alg')
    expect(jwks.getKey).not.toHaveBeenCalled()
  })

  it('rejects HS256 tokens (algorithm confusion with the public key)', async () => {
    const secret = new TextEncoder().encode(JSON.stringify(primary.publicJwk))
    const token = await new SignJWT({ iss: BOT_FRAMEWORK_ISSUER, aud: APP_ID, exp: nowSec + 600, serviceurl: SERVICE_URL })
      .setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
      .sign(secret)
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`), deps()), 'unsupported_alg')
  })

  it('rejects RS512 and PS256 even when signed by a trusted key', async () => {
    for (const alg of ['RS512', 'PS256']) {
      const key = await makeKey('key-1', ['msteams'], alg)
      const token = await sign({ key, alg })
      await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`), deps([key.publicJwk])), 'unsupported_alg')
    }
  })

  it('rejects an unknown or missing kid', async () => {
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${await sign({ kid: 'nope' })}`), deps()), 'unknown_kid')
    const noKid = await new SignJWT({ iss: BOT_FRAMEWORK_ISSUER, aud: APP_ID, exp: nowSec + 600, serviceurl: SERVICE_URL })
      .setProtectedHeader({ alg: 'RS256' })
      .sign(primary.privateKey)
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${noKid}`), deps()), 'unknown_kid')
  })

  it('rejects a key without the msteams endorsement', async () => {
    const unendorsed = await makeKey('key-u', ['webchat'])
    const missing = await makeKey('key-m', null)
    await expectCode(
      verifyBotFrameworkRequest(input(`Bearer ${await sign({ key: unendorsed })}`), deps([unendorsed.publicJwk])),
      'key_not_endorsed',
    )
    await expectCode(
      verifyBotFrameworkRequest(input(`Bearer ${await sign({ key: missing })}`), deps([missing.publicJwk])),
      'key_not_endorsed',
    )
  })

  it('rejects a token signed by a different key under a trusted kid', async () => {
    const attacker = await makeKey('key-1')
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${await sign({ key: attacker })}`), deps()), 'invalid_signature')
  })

  it('rejects a tampered payload', async () => {
    const [header, , signature] = (await sign()).split('.')
    const forged = base64url.encode(JSON.stringify({ iss: BOT_FRAMEWORK_ISSUER, aud: APP_ID, exp: nowSec + 600, serviceurl: SERVICE_URL, x: 1 }))
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${header}.${forged}.${signature}`), deps()), 'invalid_signature')
  })

  it.each([
    [{ iss: 'https://evil.example' }, [], 'wrong_issuer'],
    [{ iss: 'https://sts.windows.net/aaaabbbb/' }, [], 'wrong_issuer'],
    [{ aud: 'someone-else' }, [], 'wrong_audience'],
    [{ aud: 'https://api.botframework.com' }, [], 'wrong_audience'],
    [{ exp: nowSec - 301 }, [], 'expired'],
    [{ nbf: nowSec + 301 }, [], 'not_yet_valid'],
    [{}, ['exp'], 'missing_claim'],
    [{}, ['iss'], 'missing_claim'],
    [{}, ['aud'], 'missing_claim'],
    [{}, ['serviceurl'], 'service_url_mismatch'],
    [{ serviceurl: 'https://evil.example/' }, [], 'service_url_mismatch'],
    [{ serviceurl: 'https://smba.trafficmanager.net/emea' }, [], 'service_url_mismatch'],
    [{ tid: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }, [], 'tenant_mismatch'],
    [{ tid: 42 }, [], 'tenant_mismatch'],
  ])('rejects claims %j (omit %j) with %s', async (claims, omit, code) => {
    const token = await sign({ claims: claims as JWTPayload, omit })
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`), deps()), code)
  })

  it('rejects when the activity serviceUrl is empty', async () => {
    const token = await sign({ claims: { serviceurl: '' } })
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`, { serviceUrl: '' }), deps()), 'service_url_mismatch')
  })

  it('does not leak the token in the error message', async () => {
    const token = await sign({ claims: { aud: 'other' } })
    const error = await verifyBotFrameworkRequest(input(`Bearer ${token}`), deps()).catch((err: unknown) => err)
    expect(String((error as Error).message)).not.toContain(token.split('.')[1])
  })

  it('fails closed when the JWKS cannot be fetched', async () => {
    const jwks = createBotJwksCache({ fetchKeys: async () => { throw new Error('network down') }, now: () => NOW_MS })
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${await sign()}`), { jwks, now: () => NOW_MS }), 'jwks_unavailable')
  })
})

describe('createBotJwksCache', () => {
  it('caches keys within the TTL and refreshes after it', async () => {
    let clock = 0
    const fetchKeys = jest.fn(async () => [primary.publicJwk])
    const cache = createBotJwksCache({ fetchKeys, now: () => clock, ttlMs: 1000 })
    expect(await cache.getKey('key-1')).toBeTruthy()
    clock = 999
    expect(await cache.getKey('key-1')).toBeTruthy()
    expect(fetchKeys).toHaveBeenCalledTimes(1)
    clock = 1000
    expect(await cache.getKey('key-1')).toBeTruthy()
    expect(fetchKeys).toHaveBeenCalledTimes(2)
  })

  it('refetches once on an unknown kid to pick up a rotated key', async () => {
    let clock = 0
    const rotated = await makeKey('key-2')
    const fetchKeys = jest
      .fn<Promise<BotFrameworkJwk[]>, []>()
      .mockResolvedValueOnce([primary.publicJwk])
      .mockResolvedValue([primary.publicJwk, rotated.publicJwk])
    const jwks = createBotJwksCache({ fetchKeys, now: () => clock, minRefetchIntervalMs: 100 })
    expect(await jwks.getKey('key-1')).toBeTruthy()
    clock = 100
    const token = await sign({ key: rotated })
    await expect(verifyBotFrameworkRequest(input(`Bearer ${token}`), { jwks, now: () => NOW_MS })).resolves.toBeTruthy()
    expect(fetchKeys).toHaveBeenCalledTimes(2)
  })

  it('rate limits refetches driven by unknown kids', async () => {
    let clock = 0
    const fetchKeys = jest.fn(async () => [primary.publicJwk])
    const cache = createBotJwksCache({ fetchKeys, now: () => clock, minRefetchIntervalMs: 1000 })
    await cache.getKey('key-1')
    for (let i = 0; i < 50; i += 1) expect(await cache.getKey(`forged-${i}`)).toBeNull()
    expect(fetchKeys).toHaveBeenCalledTimes(1)
    clock = 1000
    expect(await cache.getKey('forged-x')).toBeNull()
    expect(await cache.getKey('forged-y')).toBeNull()
    expect(fetchKeys).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent fetches', async () => {
    const fetchKeys = jest.fn(async () => [primary.publicJwk])
    const cache = createBotJwksCache({ fetchKeys, now: () => 0 })
    await Promise.all(Array.from({ length: 20 }, () => cache.getKey('key-1')))
    expect(fetchKeys).toHaveBeenCalledTimes(1)
  })

  it('does not cache a failure beyond the cooldown and recovers', async () => {
    let clock = 0
    const fetchKeys = jest
      .fn<Promise<BotFrameworkJwk[]>, []>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue([primary.publicJwk])
    const cache = createBotJwksCache({ fetchKeys, now: () => clock, failureCooldownMs: 500 })
    await expectCode(cache.getKey('key-1'), 'jwks_unavailable')
    clock = 499
    await expectCode(cache.getKey('key-1'), 'jwks_unavailable')
    expect(fetchKeys).toHaveBeenCalledTimes(1)
    clock = 500
    expect(await cache.getKey('key-1')).toBeTruthy()
    expect(fetchKeys).toHaveBeenCalledTimes(2)
  })

  it('fails closed (no stale keys) when a TTL refresh fails', async () => {
    let clock = 0
    const fetchKeys = jest
      .fn<Promise<BotFrameworkJwk[]>, []>()
      .mockResolvedValueOnce([primary.publicJwk])
      .mockRejectedValue(new Error('boom'))
    const cache = createBotJwksCache({ fetchKeys, now: () => clock, ttlMs: 100 })
    expect(await cache.getKey('key-1')).toBeTruthy()
    clock = 100
    await expectCode(cache.getKey('key-1'), 'jwks_unavailable')
  })
})

describe('createBotFrameworkJwksFetcher', () => {
  const jsonResponse = (body: unknown, status = 200) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response

  it('reads jwks_uri from the OpenID metadata and keeps only RSA signing keys', async () => {
    const fetchImpl = jest.fn(async (url: string | URL | Request) => {
      if (String(url) === BOT_FRAMEWORK_OPENID_METADATA_URL) {
        return jsonResponse({ issuer: BOT_FRAMEWORK_ISSUER, jwks_uri: 'https://login.botframework.com/v1/.well-known/keys' })
      }
      return jsonResponse({ keys: [primary.publicJwk, { kty: 'EC', kid: 'ec' }, { kty: 'RSA', kid: 'enc', use: 'enc' }, { kty: 'RSA' }] })
    })
    const keys = await createBotFrameworkJwksFetcher(fetchImpl as typeof fetch)()
    expect(keys.map((key) => key.kid)).toEqual(['key-1'])
    expect(fetchImpl).toHaveBeenNthCalledWith(2, 'https://login.botframework.com/v1/.well-known/keys', expect.anything())
  })

  it.each(['https://evil.example/keys', 'http://login.botframework.com/v1/.well-known/keys', undefined])(
    'refuses a jwks_uri of %p',
    async (jwksUri) => {
      const fetchImpl = jest.fn(async () => jsonResponse({ jwks_uri: jwksUri }))
      await expect(createBotFrameworkJwksFetcher(fetchImpl as unknown as typeof fetch)()).rejects.toThrow()
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    },
  )

  it('throws on a non-2xx response', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({}, 503))
    await expect(createBotFrameworkJwksFetcher(fetchImpl as unknown as typeof fetch)()).rejects.toThrow('HTTP 503')
  })
})

describe('test JWKS opt-in', () => {
  let dir: string
  let jwksPath: string

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-jwks-'))
    jwksPath = path.join(dir, 'jwks.json')
    fs.writeFileSync(jwksPath, JSON.stringify({ keys: await getDefaultTestBotJwks() }))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function realFetch() {
    return jest.fn(async (url: string | URL | Request) =>
      ({
        ok: true,
        status: 200,
        json: async () =>
          String(url) === BOT_FRAMEWORK_OPENID_METADATA_URL
            ? { jwks_uri: 'https://login.botframework.com/v1/.well-known/keys' }
            : { keys: [primary.publicJwk] },
      }) as Response,
    )
  }

  it.each([
    [{ [TEAMS_FAKE_CONNECTOR_ENV]: '1', [TEAMS_TEST_JWKS_PATH_ENV]: '/x.json' }, '/x.json'],
    [{ [TEAMS_FAKE_CONNECTOR_ENV]: 'true', [TEAMS_TEST_JWKS_PATH_ENV]: ' /x.json ', NODE_ENV: 'production' }, '/x.json'],
    [{ [TEAMS_TEST_JWKS_PATH_ENV]: '/x.json', NODE_ENV: 'test' }, null],
    [{ [TEAMS_FAKE_CONNECTOR_ENV]: '0', [TEAMS_TEST_JWKS_PATH_ENV]: '/x.json' }, null],
    [{ [TEAMS_FAKE_CONNECTOR_ENV]: '1' }, null],
    [{ [TEAMS_FAKE_CONNECTOR_ENV]: '1', [TEAMS_TEST_JWKS_PATH_ENV]: '  ' }, null],
    [{}, null],
  ])('resolveTestJwksPath(%p) is %p', (env, expected) => {
    expect(resolveTestJwksPath(env)).toBe(expected)
  })

  it('verifies a token signed by the per-run key from the configured public JWKS file, in any NODE_ENV', async () => {
    const env = { [TEAMS_FAKE_CONNECTOR_ENV]: '1', [TEAMS_TEST_JWKS_PATH_ENV]: jwksPath, NODE_ENV: 'production' }
    const fetchImpl = realFetch()
    const jwks = createBotJwksCache({ fetchKeys: resolveBotJwksFetcher(env, fetchImpl as typeof fetch) })
    const token = await signFakeBotToken({ appId: APP_ID, serviceUrl: SERVICE_URL })
    await expect(verifyBotFrameworkRequest(input(`Bearer ${token}`), { jwks })).resolves.toMatchObject({ appId: APP_ID })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects a token from a key that is not in the configured file', async () => {
    const env = { [TEAMS_FAKE_CONNECTOR_ENV]: '1', [TEAMS_TEST_JWKS_PATH_ENV]: jwksPath }
    const jwks = createBotJwksCache({ fetchKeys: resolveBotJwksFetcher(env) })
    const token = await signFakeBotToken({ appId: APP_ID, serviceUrl: SERVICE_URL, key: await createTestBotKey() })
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`), { jwks }), 'unknown_kid')
  })

  it('fails closed with jwks_unavailable when the configured file is missing', async () => {
    const env = { [TEAMS_FAKE_CONNECTOR_ENV]: '1', [TEAMS_TEST_JWKS_PATH_ENV]: path.join(dir, 'missing.json') }
    const jwks = createBotJwksCache({ fetchKeys: resolveBotJwksFetcher(env) })
    const token = await signFakeBotToken({ appId: APP_ID, serviceUrl: SERVICE_URL })
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`), { jwks }), 'jwks_unavailable')
  })

  it.each([
    ['the fake flag alone', { [TEAMS_FAKE_CONNECTOR_ENV]: '1', NODE_ENV: 'test' }],
    ['the JWKS path without the fake flag', { NODE_ENV: 'test' }],
  ])('%s keeps Bot Framework as the only trust anchor', async (_label, base) => {
    const env: Record<string, string> = { ...base }
    if (!env[TEAMS_FAKE_CONNECTOR_ENV]) env[TEAMS_TEST_JWKS_PATH_ENV] = jwksPath
    const fetchImpl = realFetch()
    const jwks = createBotJwksCache({ fetchKeys: resolveBotJwksFetcher(env, fetchImpl as typeof fetch) })
    const token = await signFakeBotToken({ appId: APP_ID, serviceUrl: SERVICE_URL })
    await expectCode(verifyBotFrameworkRequest(input(`Bearer ${token}`), { jwks }), 'unknown_kid')
    expect(fetchImpl).toHaveBeenCalledWith(BOT_FRAMEWORK_OPENID_METADATA_URL, expect.anything())
  })
})
