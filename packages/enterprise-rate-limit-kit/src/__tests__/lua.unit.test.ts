import { EventEmitter } from 'node:events'
import type { Redis } from 'ioredis'
import {
  RATE_LIMIT_LUA_ACL_COMMANDS,
  RATE_LIMIT_LUA_SCRIPTS,
  formatRateLimitRedisKey,
  isNoScriptError,
  parseLuaDecisionTuple,
} from '../lua'
import {
  DEFAULT_TOKEN_REFRESH_SKEW_MS,
  MANAGED_REAUTH_FLOOR_MS,
  createCachedCredentialsProvider,
} from '../credentials'
import {
  buildZeroResendClusterOptions,
  buildZeroResendRedisOptions,
  createManagedRespRateLimitStore,
} from '../resp'

describe('single-key deterministic Lua scripts & managed RESP runner', () => {
  it('uses only single-key KEYS[1] operations, zero redis.call("TIME"), and minimal ACL commands', () => {
    const allowedCommands = new Set<string>(RATE_LIMIT_LUA_ACL_COMMANDS.map((c) => c.toUpperCase()))

    for (const [name, script] of Object.entries(RATE_LIMIT_LUA_SCRIPTS)) {
      expect(script.sha1).toMatch(/^[0-9a-f]{40}$/)
      expect(script.source).toContain('KEYS[1]')
      expect(script.source).not.toContain('KEYS[2]')
      expect(script.source).not.toMatch(/redis\.call\s*\(\s*['"]TIME['"]/i)

      const calls = [...script.source.matchAll(/redis\.call\s*\(\s*['"]([A-Z]+)['"]/gi)].map((m) => m[1].toUpperCase())
      expect(calls.length).toBeGreaterThan(0)
      for (const cmd of calls) {
        expect(allowedCommands.has(cmd)).toBe(true)
      }
      if (name === 'consume') {
        expect(script.source).toContain('PTTL')
        expect(script.source).toContain('PEXPIRE')
        expect(script.source).toContain('PERSIST')
      }
    }
  })

  it('formats hash-tagged single-key bucket addresses without double prefixing', () => {
    const key = formatRateLimitRedisKey('prod-eu', 'abcdef0123456789')
    expect(key).toBe('prod-eu:rl:{abcdef0123456789}')
  })

  it('parses Lua decision tuples and detects NOSCRIPT errors accurately', () => {
    expect(parseLuaDecisionTuple([1, 2, 3, 59_500], 'open-mercato/aws-elasticache')).toEqual({
      allowed: true,
      consumedPoints: 2,
      remainingPoints: 3,
      msBeforeNext: 59_500,
    })
    expect(parseLuaDecisionTuple([0, 3, 0, -1], 'open-mercato/aws-elasticache')).toEqual({
      allowed: false,
      consumedPoints: 3,
      remainingPoints: 0,
      msBeforeNext: -1,
    })
    expect(isNoScriptError(new Error('NOSCRIPT No matching script. Please use EVAL.'))).toBe(true)
    expect(isNoScriptError(new Error('Connection is closed'))).toBe(false)
  })

  it('enforces zero-resend options on both standalone Redis and Cluster options', () => {
    const redisOpts = buildZeroResendRedisOptions(
      {
        mode: 'standalone',
        host: 'valkey.example.com',
        port: 6379,
        tls: { rejectUnauthorized: true, servername: 'valkey.example.com' },
        connectTimeoutMs: 3_000,
        commandTimeoutMs: 1_000,
      },
      { username: 'om-rl', password: 'token' },
    )
    expect(redisOpts.autoResendUnfulfilledCommands).toBe(false)
    expect(redisOpts.maxRetriesPerRequest).toBe(0)
    expect(redisOpts.enableOfflineQueue).toBe(false)
    expect(redisOpts.tls?.rejectUnauthorized).toBe(true)

    const clusterOpts = buildZeroResendClusterOptions({
      mode: 'cluster',
      nodes: [{ host: 'valkey-cluster.example.com', port: 6379 }],
      tls: { rejectUnauthorized: true, ca: '---CA---' },
      connectTimeoutMs: 3_000,
      commandTimeoutMs: 1_000,
    })
    expect(clusterOpts.enableOfflineQueue).toBe(false)
    expect(clusterOpts.scaleReads).toBe('master')
  })

  it('runs EVALSHA -> one-shot NOSCRIPT -> EVAL, and NEVER retries on socket drop/timeout', async () => {
    const evalshaMock = jest.fn()
    const evalMock = jest.fn()
    const pingMock = jest.fn().mockResolvedValue('PONG')
    const quitMock = jest.fn().mockResolvedValue('OK')

    class FakeRedis extends EventEmitter {
      status = 'ready'
      options: Record<string, unknown> = {}
      evalsha = evalshaMock
      eval = evalMock
      ping = pingMock
      quit = quitMock
      disconnect = jest.fn()
      connect = jest.fn().mockResolvedValue(undefined)
      auth = jest.fn().mockResolvedValue('OK')
    }

    const fake = new FakeRedis()
    const creds = createCachedCredentialsProvider(
      async () => ({ username: 'om', password: 'secret-token', expiresAt: Date.now() + 900_000 }),
      {
        providerId: 'open-mercato/aws-elasticache',
        sourceLabel: 'test-iam',
        refreshSkewMs: DEFAULT_TOKEN_REFRESH_SKEW_MS,
      },
    )

    const store = await createManagedRespRateLimitStore({
      providerId: 'open-mercato/aws-elasticache',
      namespace: 'prod',
      endpoint: {
        mode: 'standalone',
        host: 'valkey.internal',
        port: 6379,
        tls: { rejectUnauthorized: true, servername: 'valkey.internal' },
        connectTimeoutMs: 3_000,
        commandTimeoutMs: 1_000,
      },
      credentialsProvider: creds,
      reauthIntervalMs: 600_000,
      clientFactory: () => fake as unknown as Redis,
    })

    // 1. NOSCRIPT triggers exactly one EVAL fallback
    evalshaMock.mockRejectedValueOnce(new Error('NOSCRIPT No matching script'))
    evalMock.mockResolvedValueOnce([1, 1, 4, 60_000])
    const res = await store.consume('bucket-1', { points: 5, durationSec: 60, blockDurationSec: 0 }, 1)
    expect(res).toEqual({ allowed: true, consumedPoints: 1, remainingPoints: 4, msBeforeNext: 60_000 })
    expect(evalshaMock).toHaveBeenCalledTimes(1)
    expect(evalMock).toHaveBeenCalledTimes(1)

    // 2. Socket drop / timeout after possible commit MUST NOT retry (zero double-consume)
    evalshaMock.mockRejectedValueOnce(new Error('Command timed out after socket drop'))
    await expect(
      store.consume('bucket-1', { points: 5, durationSec: 60, blockDurationSec: 0 }, 1),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(evalshaMock).toHaveBeenCalledTimes(2)
    expect(evalMock).toHaveBeenCalledTimes(1) // never re-sent via EVAL

    expect(await store.healthcheck()).toMatchObject({ ok: true })
    await store.close()
    expect(quitMock).toHaveBeenCalledTimes(1)
  })

  it('caches short-lived credentials with 5 min skew and clamps reauth delay to 5 s floor', async () => {
    let clock = 1_000_000
    let fetchCount = 0
    const creds = createCachedCredentialsProvider(
      async () => {
        fetchCount += 1
        return { username: 'u', password: `tok-${fetchCount}`, expiresAt: clock + 900_000 }
      },
      {
        providerId: 'open-mercato/aws-elasticache',
        sourceLabel: 'AWS IAM',
        refreshSkewMs: DEFAULT_TOKEN_REFRESH_SKEW_MS,
        now: () => clock,
      },
    )

    const c1 = await creds()
    const c2 = await creds()
    expect(c1.password).toBe('tok-1')
    expect(c2.password).toBe('tok-1')
    expect(fetchCount).toBe(1)

    // Advance close to expiry -> floor clamps to 5000ms
    clock += 899_000
    expect(creds.nextRefreshDelayMs(600_000)).toBe(MANAGED_REAUTH_FLOOR_MS)

    // Stale token triggers refresh
    const c3 = await creds()
    expect(c3.password).toBe('tok-2')
    expect(fetchCount).toBe(2)
  })
})
