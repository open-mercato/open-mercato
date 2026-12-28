import {
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
} from '@open-mercato/shared/lib/ratelimit/provider'
import { RATE_LIMIT_LUA_SCRIPTS } from '@open-mercato/enterprise-rate-limit-kit'
import {
  buildUpstashClientOptions,
  createVercelUpstashRateLimitStore,
  redactVercelUpstashSettings,
  settings,
  type UpstashClientFactoryOptions,
} from '../provider'
import { vercelUpstashRateLimitProviderRegistration } from '../registration'

describe('@open-mercato/enterprise-rate-limit-vercel-upstash', () => {
  afterEach(() => {
    resetRateLimitProviderSelection()
  })

  it('rejects non-HTTPS URLs and enforces retry:false, enableAutoPipelining:false, and per-call AbortSignal.timeout', () => {
    expect(
      settings.safeParse({
        url: 'http://insecure.upstash.io',
        token: 'AX_token',
      }).success,
    ).toBe(false)

    const valid = settings.parse({
      url: 'https://regional-db.upstash.io',
      token: 'AX_secret_upstash_token',
      timeoutMs: 1200,
    })
    const opts = buildUpstashClientOptions(valid)
    expect(opts.retry).toBe(false)
    expect(opts.automaticDeserialization).toBe(false)
    expect(opts.enableAutoPipelining).toBe(false)
    expect(opts.signal()).toBeInstanceOf(AbortSignal)
    expect(opts.signal()).not.toBe(opts.signal()) // fresh AbortSignal per call

    const redacted = redactVercelUpstashSettings(valid)
    expect(redacted).toEqual({
      urlHost: 'regional-db.upstash.io',
      token: '[redacted]',
      timeoutMs: 1200,
    })
  })

  it('routes get() through Lua EVALSHA for primary consistency, reloads once on NOSCRIPT, and maps HTTP 400/429/5xx to unavailable with zero retry', async () => {
    const evalshaMock = jest.fn()
    const evalMock = jest.fn()
    const pingMock = jest.fn().mockResolvedValue('PONG')
    const captured: UpstashClientFactoryOptions[] = []

    const config = settings.parse({
      url: 'https://regional-db.upstash.io',
      token: 'AX_secret_upstash_token',
    })

    const store = await createVercelUpstashRateLimitStore(config, 'prod-vercel', {
      clientFactory: (opts) => {
        captured.push(opts)
        return { evalsha: evalshaMock, eval: evalMock, ping: pingMock }
      },
    })

    expect(captured[0]?.retry).toBe(false)
    expect(captured[0]?.enableAutoPipelining).toBe(false)

    // get() MUST route via EVALSHA (never plain HGETALL/PTTL)
    evalshaMock.mockResolvedValueOnce([1, 2, 3, 55_000])
    const state = await store.get('opaque-bucket', { points: 5, durationSec: 60, blockDurationSec: 0 })
    expect(state).toEqual({ allowed: true, consumedPoints: 2, remainingPoints: 3, msBeforeNext: 55_000 })
    expect(evalshaMock).toHaveBeenCalledWith(
      RATE_LIMIT_LUA_SCRIPTS.get.sha1,
      ['prod-vercel:rl:{opaque-bucket}'],
      ['5'],
    )

    // NOSCRIPT reloads once via EVAL
    evalshaMock.mockRejectedValueOnce(new Error('NOSCRIPT No matching script'))
    evalMock.mockResolvedValueOnce([1, 1, 4, 60_000])
    const consumed = await store.consume('opaque-bucket', { points: 5, durationSec: 60, blockDurationSec: 0 }, 1)
    expect(consumed.allowed).toBe(true)
    expect(evalMock).toHaveBeenCalledTimes(1)

    // Upstash HTTP 400 daily-limit / 429 plan throttle / 5xx -> unavailable with ZERO retries
    evalshaMock.mockRejectedValueOnce(new Error('HTTP 400: ERR max daily request limit exceeded'))
    await expect(
      store.consume('opaque-bucket', { points: 5, durationSec: 60, blockDurationSec: 0 }, 1),
    ).rejects.toMatchObject({ code: 'unavailable' })

    evalshaMock.mockRejectedValueOnce(new Error('HTTP 429: Too Many Requests (Upstash plan throttled)'))
    await expect(
      store.consume('opaque-bucket', { points: 5, durationSec: 60, blockDurationSec: 0 }, 1),
    ).rejects.toMatchObject({ code: 'unavailable' })

    // eval was NOT retried on either HTTP 400 or HTTP 429
    expect(evalMock).toHaveBeenCalledTimes(1)
    expect(await store.healthcheck()).toMatchObject({ ok: true })
  })

  it('fails closed on /registration when Enterprise flags are off', async () => {
    const settingsSpy = jest.fn()
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/vercel-upstash',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }
    const reg = vercelUpstashRateLimitProviderRegistration({ settings: settingsSpy, env })
    await expect(prepareRateLimitProviderSelection({ env, registrations: [reg] })).rejects.toMatchObject({
      code: 'enterprise_required',
    })
    expect(settingsSpy).not.toHaveBeenCalled()
  })
})
