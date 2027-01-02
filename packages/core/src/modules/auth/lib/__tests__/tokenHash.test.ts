import { createHmac } from 'node:crypto'

const SECRET_ENV_KEYS = ['AUTH_TOKEN_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET'] as const
const MANAGED_ENV_KEYS = [
  ...SECRET_ENV_KEYS,
  'AUTH_TOKEN_SECRET_PREVIOUS',
  'AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT',
  'JWT_SECRET',
  'NODE_ENV',
  'OM_ALLOW_DEV_AUTH_SECRET',
] as const
const DEV_ONLY_SECRET = 'om-auth-token-dev-only-secret'

type EnvOverrides = Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>>

type TokenHashModule = {
  hashAuthToken: (rawToken: string) => string
  hashAuthTokenLegacyCandidates: (rawToken: string, now?: Date) => string[]
  getAuthTokenHashCandidates: (rawToken: string, now?: Date) => string[]
  authTokenLookupFilter: (rawToken: string, now?: Date) => string | { $in: string[] }
}

function loadTokenHashModule(overrides: EnvOverrides): TokenHashModule {
  for (const key of MANAGED_ENV_KEYS) delete process.env[key]
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[key] = value
  }
  let mod: TokenHashModule | undefined
  jest.isolateModules(() => {
    mod = require('../tokenHash')
  })
  if (!mod) throw new Error('[internal] tokenHash module failed to load')
  return mod
}

function hmac(secret: string, rawToken: string): string {
  return createHmac('sha256', secret).update(rawToken).digest('hex')
}

describe('hashAuthToken secret resolution', () => {
  const originalEnv: Record<string, string | undefined> = {}

  beforeAll(() => {
    for (const key of MANAGED_ENV_KEYS) originalEnv[key] = process.env[key]
  })

  afterEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
  })

  it('uses the configured secret in any environment', () => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: 'staging', AUTH_TOKEN_SECRET: 'configured-secret' })
    expect(hashAuthToken('raw-token')).toBe(hmac('configured-secret', 'raw-token'))
  })

  it.each(SECRET_ENV_KEYS)('accepts %s as the token hashing secret', (key) => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: 'preview', [key]: `secret-from-${key}` })
    expect(hashAuthToken('raw-token')).toBe(hmac(`secret-from-${key}`, 'raw-token'))
  })

  it('never falls back to JWT_SECRET for token hashing', () => {
    const prod = loadTokenHashModule({ NODE_ENV: 'production', JWT_SECRET: 'j'.repeat(64) })
    expect(() => prod.hashAuthToken('raw-token')).toThrow(/Refusing to start in production/)

    const staging = loadTokenHashModule({ NODE_ENV: 'staging', JWT_SECRET: 'j'.repeat(64) })
    expect(() => staging.hashAuthToken('raw-token')).toThrow(/OM_ALLOW_DEV_AUTH_SECRET/)

    const dev = loadTokenHashModule({ NODE_ENV: 'test', JWT_SECRET: 'j'.repeat(64) })
    expect(dev.hashAuthToken('raw-token')).toBe(hmac(DEV_ONLY_SECRET, 'raw-token'))
    expect(dev.hashAuthToken('raw-token')).not.toBe(hmac('j'.repeat(64), 'raw-token'))
  })

  it('throws in production without a secret', () => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: 'production', OM_ALLOW_DEV_AUTH_SECRET: 'true' })
    expect(() => hashAuthToken('raw-token')).toThrow(/Refusing to start in production/)
  })

  it.each(['staging', 'preview', 'qa'])('fails closed for NODE_ENV=%s without a secret or opt-in', (nodeEnv) => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: nodeEnv })
    expect(() => hashAuthToken('raw-token')).toThrow(/OM_ALLOW_DEV_AUTH_SECRET/)
  })

  it('fails closed for a non-dev NODE_ENV when the opt-in is explicitly false', () => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: 'staging', OM_ALLOW_DEV_AUTH_SECRET: 'false' })
    expect(() => hashAuthToken('raw-token')).toThrow(/OM_ALLOW_DEV_AUTH_SECRET/)
  })

  it('uses the dev-only secret for a non-dev NODE_ENV only with the explicit opt-in', () => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: 'staging', OM_ALLOW_DEV_AUTH_SECRET: 'true' })
    expect(hashAuthToken('raw-token')).toBe(hmac(DEV_ONLY_SECRET, 'raw-token'))
  })

  it.each(['development', 'test', undefined])('keeps the dev-only fallback for NODE_ENV=%s', (nodeEnv) => {
    const { hashAuthToken } = loadTokenHashModule({ NODE_ENV: nodeEnv })
    expect(hashAuthToken('raw-token')).toBe(hmac(DEV_ONLY_SECRET, 'raw-token'))
  })
})

describe('auth token secret transition verification', () => {
  const originalEnv: Record<string, string | undefined> = {}

  beforeAll(() => {
    for (const key of MANAGED_ENV_KEYS) originalEnv[key] = process.env[key]
  })

  afterEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
  })

  it('hashes new tokens with AUTH_TOKEN_SECRET and accepts legacy AUTH_SECRET/NEXTAUTH_SECRET hashes only during an active transition window', () => {
    const freshSecret = 'a'.repeat(64)
    const legacyAuthSecret = 'b'.repeat(64)
    const legacyNextAuthSecret = 'c'.repeat(64)
    const jwtSecret = 'd'.repeat(64)
    const cutover = '2027-01-09T00:00:00.000Z'
    const duringWindow = new Date('2027-01-05T00:00:00.000Z')
    const afterWindow = new Date('2027-01-09T00:00:00.000Z')

    const mod = loadTokenHashModule({
      NODE_ENV: 'production',
      AUTH_TOKEN_SECRET: freshSecret,
      AUTH_SECRET: legacyAuthSecret,
      NEXTAUTH_SECRET: legacyNextAuthSecret,
      JWT_SECRET: jwtSecret,
      AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT: cutover,
    })

    // New tokens always use AUTH_TOKEN_SECRET
    expect(mod.hashAuthToken('raw-token')).toBe(hmac(freshSecret, 'raw-token'))

    // During transition window: primary + AUTH_SECRET + NEXTAUTH_SECRET are accepted, NEVER JWT_SECRET
    const activeCandidates = mod.getAuthTokenHashCandidates('raw-token', duringWindow)
    expect(activeCandidates).toEqual([
      hmac(freshSecret, 'raw-token'),
      hmac(legacyAuthSecret, 'raw-token'),
      hmac(legacyNextAuthSecret, 'raw-token'),
    ])
    expect(activeCandidates).not.toContain(hmac(jwtSecret, 'raw-token'))
    expect(mod.authTokenLookupFilter('raw-token', duringWindow)).toEqual({ $in: activeCandidates })

    // Once transition window passes: only AUTH_TOKEN_SECRET is accepted
    expect(mod.getAuthTokenHashCandidates('raw-token', afterWindow)).toEqual([hmac(freshSecret, 'raw-token')])
    expect(mod.authTokenLookupFilter('raw-token', afterWindow)).toBe(hmac(freshSecret, 'raw-token'))
  })

  it('does not accept AUTH_SECRET or NEXTAUTH_SECRET alongside AUTH_TOKEN_SECRET when no transition window is active', () => {
    const freshSecret = 'a'.repeat(64)
    const legacyAuthSecret = 'b'.repeat(64)
    const mod = loadTokenHashModule({
      NODE_ENV: 'production',
      AUTH_TOKEN_SECRET: freshSecret,
      AUTH_SECRET: legacyAuthSecret,
    })

    expect(mod.getAuthTokenHashCandidates('raw-token')).toEqual([hmac(freshSecret, 'raw-token')])
    expect(mod.authTokenLookupFilter('raw-token')).toBe(hmac(freshSecret, 'raw-token'))
  })

  it('accepts explicit AUTH_TOKEN_SECRET_PREVIOUS until removed or cutover expires', () => {
    const freshSecret = 'a'.repeat(64)
    const previousSecret = 'e'.repeat(64)
    const duringWindow = new Date('2027-01-05T00:00:00.000Z')
    const afterWindow = new Date('2027-01-10T00:00:00.000Z')

    const unbounded = loadTokenHashModule({
      NODE_ENV: 'production',
      AUTH_TOKEN_SECRET: freshSecret,
      AUTH_TOKEN_SECRET_PREVIOUS: previousSecret,
    })
    expect(unbounded.getAuthTokenHashCandidates('raw-token', duringWindow)).toEqual([
      hmac(freshSecret, 'raw-token'),
      hmac(previousSecret, 'raw-token'),
    ])

    const bounded = loadTokenHashModule({
      NODE_ENV: 'production',
      AUTH_TOKEN_SECRET: freshSecret,
      AUTH_TOKEN_SECRET_PREVIOUS: previousSecret,
      AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT: '2027-01-09T00:00:00.000Z',
    })
    expect(bounded.getAuthTokenHashCandidates('raw-token', duringWindow)).toEqual([
      hmac(freshSecret, 'raw-token'),
      hmac(previousSecret, 'raw-token'),
    ])
    expect(bounded.getAuthTokenHashCandidates('raw-token', afterWindow)).toEqual([
      hmac(freshSecret, 'raw-token'),
    ])

    const disabled = loadTokenHashModule({
      NODE_ENV: 'production',
      AUTH_TOKEN_SECRET: freshSecret,
      AUTH_TOKEN_SECRET_PREVIOUS: previousSecret,
      AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT: '0',
    })
    expect(disabled.getAuthTokenHashCandidates('raw-token', duringWindow)).toEqual([
      hmac(freshSecret, 'raw-token'),
    ])
  })
})
