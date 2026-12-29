import { readRateLimitConfig, readRateLimitEnabled } from '../config'

describe('readRateLimitConfig', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('defaults to enabled when no env is set', () => {
    delete process.env.RATE_LIMIT_ENABLED
    delete process.env.OM_INTEGRATION_TEST
    expect(readRateLimitConfig().enabled).toBe(true)
  })

  it('keeps the rl key prefix unchanged when REDIS_KEY_PREFIX is unset', () => {
    delete process.env.REDIS_KEY_PREFIX
    delete process.env.RATE_LIMIT_KEY_PREFIX
    expect(readRateLimitConfig().keyPrefix).toBe('rl')
  })

  it('nests the rate-limit key prefix under REDIS_KEY_PREFIX', () => {
    process.env.REDIS_KEY_PREFIX = 'om-stg'
    delete process.env.RATE_LIMIT_KEY_PREFIX
    expect(readRateLimitConfig().keyPrefix).toBe('om-stg:rl')
    process.env.RATE_LIMIT_KEY_PREFIX = 'limits'
    expect(readRateLimitConfig().keyPrefix).toBe('om-stg:limits')
    process.env.RATE_LIMIT_KEY_PREFIX = ''
    expect(readRateLimitConfig().keyPrefix).toBe('om-stg')
    delete process.env.REDIS_KEY_PREFIX
    expect(readRateLimitConfig().keyPrefix).toBe('')
  })

  it('defaults to direct mode when proxy depth is not configured', () => {
    delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH

    expect(readRateLimitConfig().trustProxyDepth).toBe(0)
  })

  it.each(['-1', '1.5', 'not-a-number'])('falls back to direct mode for invalid proxy depth %s', (value) => {
    process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = value

    expect(readRateLimitConfig().trustProxyDepth).toBe(0)
  })

  it('honors RATE_LIMIT_ENABLED=false', () => {
    process.env.RATE_LIMIT_ENABLED = 'false'
    delete process.env.OM_INTEGRATION_TEST
    expect(readRateLimitConfig().enabled).toBe(false)
  })

  it('forces enabled=false under OM_INTEGRATION_TEST=true even when RATE_LIMIT_ENABLED=true', () => {
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.OM_INTEGRATION_TEST = 'true'
    expect(readRateLimitConfig().enabled).toBe(false)
  })

  it('ignores OM_INTEGRATION_TEST=false', () => {
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.OM_INTEGRATION_TEST = 'false'
    expect(readRateLimitConfig().enabled).toBe(true)
  })
})

describe('explicit integration rate-limit verification', () => {
  const originalEnv = { ...process.env }
  afterEach(() => { process.env = { ...originalEnv } })

  it('enables real counters only for an opted-in test environment', () => {
    process.env.OM_INTEGRATION_TEST = 'true'
    process.env.OM_TEST_MODE = '1'
    process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
    expect(readRateLimitConfig().enabled).toBe(true)
  })

  it('keeps integration counters disabled without the test-mode guard', () => {
    process.env.OM_INTEGRATION_TEST = 'true'
    delete process.env.OM_TEST_MODE
    process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
    expect(readRateLimitConfig().enabled).toBe(false)
  })

  it('keeps production counters enabled when integration flags are present', () => {
    Object.assign(process.env, {
      NODE_ENV: 'production',
      OM_INTEGRATION_TEST: 'true',
      OM_TEST_MODE: '1',
      OM_TEST_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
    })
    expect(readRateLimitEnabled()).toBe(true)
  })

  it('cannot enable a disabled production limiter through the test switch', () => {
    delete process.env.OM_INTEGRATION_TEST
    process.env.OM_TEST_MODE = '1'
    process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
    process.env.RATE_LIMIT_ENABLED = 'false'
    expect(readRateLimitConfig().enabled).toBe(false)
  })
})

describe('readRateLimitEnabled', () => {
  const originalEnv = { ...process.env }
  afterEach(() => { process.env = { ...originalEnv } })

  it('reads RATE_LIMIT_ENABLED=false without validating an unused invalid strategy', () => {
    delete process.env.OM_INTEGRATION_TEST
    process.env.RATE_LIMIT_ENABLED = 'false'
    process.env.RATE_LIMIT_STRATEGY = 'not-a-strategy'
    expect(readRateLimitEnabled()).toBe(false)
    expect(() => readRateLimitConfig()).toThrow('Invalid RATE_LIMIT_STRATEGY')
  })

  it('reports enabled for an enabled deployment whose strategy is invalid', () => {
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.RATE_LIMIT_ENABLED
    process.env.RATE_LIMIT_STRATEGY = 'not-a-strategy'
    expect(readRateLimitEnabled()).toBe(true)
  })

  it.each([
    [{ OM_INTEGRATION_TEST: 'true', RATE_LIMIT_ENABLED: 'true' }, false],
    [{ OM_INTEGRATION_TEST: 'true', OM_TEST_MODE: '1', OM_TEST_RATE_LIMIT_MODE: 'enabled', RATE_LIMIT_ENABLED: 'false' }, true],
  ])('keeps the integration-test opt-in semantics for %j', (env, expected) => {
    delete process.env.OM_TEST_MODE
    delete process.env.OM_TEST_RATE_LIMIT_MODE
    Object.assign(process.env, env)
    expect(readRateLimitEnabled()).toBe(expected)
  })
})
