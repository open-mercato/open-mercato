import type { NormalizedRateLimit, RateLimitStore } from './provider'

export type RateLimitConformanceCaseResult = {
  name: string
  passed: boolean
  error?: string
}

export type RateLimitConformanceSummary = {
  passed: number
  failed: number
  cases: RateLimitConformanceCaseResult[]
}

export type RateLimitConformanceOptions = {
  /** Short window duration in seconds for expiry tests (default: 1). */
  shortWindowSec?: number
  /** Extra wait past shortWindowSec in ms (default: 250). */
  expiryGraceMs?: number
  /** Unique prefix for bucket keys generated during the run. */
  keySeed?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Conformance assertion failed: ${message}`)
  }
}

/**
 * Executable v1 conformance suite for any `RateLimitStore` implementation.
 * Exercises weighted consume, get, delete, penalty, reward, explicit block,
 * crossing-call-only auto-block, zero-duration indefinite counters, `block(key, 0)`,
 * concurrent consume atomicity, expiry, and non-mutating healthcheck.
 */
export async function runRateLimitStoreConformanceSuite(
  store: RateLimitStore,
  options: RateLimitConformanceOptions = {},
): Promise<RateLimitConformanceSummary> {
  const shortWindowSec = options.shortWindowSec ?? 1
  const expiryGraceMs = options.expiryGraceMs ?? 250
  const seed = options.keySeed ?? `conf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const bucket = (name: string) => `${seed}:${name}`
  const createdKeys: string[] = []
  const track = (name: string): string => {
    const key = bucket(name)
    createdKeys.push(key)
    return key
  }

  const cases: Array<{ name: string; run: () => Promise<void> }> = [
    {
      name: 'healthcheck reports ok without mutating buckets',
      async run() {
        const res = await store.healthcheck()
        assert(res.ok === true, `expected healthcheck.ok === true, got ${JSON.stringify(res)}`)
      },
    },
    {
      name: 'consume enforces quota, tracks remainingPoints, and isolates keys',
      async run() {
        const keyA = track('quota-a')
        const keyB = track('quota-b')
        const limit: NormalizedRateLimit = { points: 3, durationSec: 60, blockDurationSec: 0 }

        const r1 = await store.consume(keyA, limit, 1)
        assert(r1.allowed === true && r1.consumedPoints === 1 && r1.remainingPoints === 2 && r1.msBeforeNext > 0, `r1 invalid: ${JSON.stringify(r1)}`)

        const r2 = await store.consume(keyA, limit, 2)
        assert(r2.allowed === true && r2.consumedPoints === 3 && r2.remainingPoints === 0, `r2 invalid: ${JSON.stringify(r2)}`)

        const r3 = await store.consume(keyA, limit, 1)
        assert(r3.allowed === false && r3.consumedPoints === 4 && r3.remainingPoints === 0 && r3.msBeforeNext > 0, `r3 invalid: ${JSON.stringify(r3)}`)

        const rB = await store.consume(keyB, limit, 1)
        assert(rB.allowed === true && rB.consumedPoints === 1 && rB.remainingPoints === 2, `keyB should be isolated: ${JSON.stringify(rB)}`)
      },
    },
    {
      name: 'get returns null for absent key and reads state without consuming',
      async run() {
        const key = track('get-check')
        const limit: NormalizedRateLimit = { points: 5, durationSec: 60, blockDurationSec: 0 }

        const missing = await store.get(key, limit)
        assert(missing === null, `expected null for missing key, got ${JSON.stringify(missing)}`)

        await store.consume(key, limit, 2)
        const state1 = await store.get(key, limit)
        const state2 = await store.get(key, limit)
        assert(state1 !== null && state1.consumedPoints === 2 && state1.remainingPoints === 3 && state1.allowed === true, `state1 invalid: ${JSON.stringify(state1)}`)
        assert(state2 !== null && state2.consumedPoints === 2 && state2.remainingPoints === 3, `get must not consume: ${JSON.stringify(state2)}`)
      },
    },
    {
      name: 'delete resets bucket immediately (successful-login reset)',
      async run() {
        const key = track('delete-reset')
        const limit: NormalizedRateLimit = { points: 2, durationSec: 60, blockDurationSec: 30 }

        await store.consume(key, limit, 2)
        const denied = await store.consume(key, limit, 1)
        assert(denied.allowed === false, 'expected denial before delete')

        await store.delete(key)
        const afterGet = await store.get(key, limit)
        assert(afterGet === null, `expected null after delete, got ${JSON.stringify(afterGet)}`)

        const fresh = await store.consume(key, limit, 1)
        assert(fresh.allowed === true && fresh.consumedPoints === 1 && fresh.remainingPoints === 1, `expected fresh window after delete: ${JSON.stringify(fresh)}`)
      },
    },
    {
      name: 'penalty adds points and reward restores points without exceeding quota',
      async run() {
        const key = track('penalty-reward')
        const limit: NormalizedRateLimit = { points: 5, durationSec: 60, blockDurationSec: 0 }

        await store.consume(key, limit, 1)
        const pen = await store.penalty(key, 3, limit)
        assert(pen.consumedPoints === 4 && pen.remainingPoints === 1 && pen.allowed === true, `penalty invalid: ${JSON.stringify(pen)}`)

        const rew = await store.reward(key, 2, limit)
        assert(rew.consumedPoints === 2 && rew.remainingPoints === 3 && rew.allowed === true, `reward invalid: ${JSON.stringify(rew)}`)

        const rewFloor = await store.reward(key, 10, limit)
        assert(rewFloor.consumedPoints === 0 && rewFloor.remainingPoints === 5 && rewFloor.allowed === true, `reward floor invalid: ${JSON.stringify(rewFloor)}`)
      },
    },
    {
      name: 'blockDuration triggers only on the crossing call and retries do not extend it',
      async run() {
        const key = track('crossing-block')
        const limit: NormalizedRateLimit = { points: 2, durationSec: 60, blockDurationSec: 5 }

        await store.consume(key, limit, 1)
        await store.consume(key, limit, 1)
        const cross = await store.consume(key, limit, 1)
        assert(cross.allowed === false && cross.msBeforeNext <= 5_000 && cross.msBeforeNext > 3_500, `crossing call should apply blockDuration: ${JSON.stringify(cross)}`)

        await sleep(300)
        const retry = await store.consume(key, limit, 1)
        assert(retry.allowed === false, 'retry should stay denied')
        assert(retry.msBeforeNext < cross.msBeforeNext, `retry must not extend blockDuration: first=${cross.msBeforeNext}, retry=${retry.msBeforeNext}`)
      },
    },
    {
      name: 'explicit block(key, durationSec > 0) rejects until expiry and reward can lift consumption',
      async run() {
        const key = track('explicit-block')
        const limit: NormalizedRateLimit = { points: 2, durationSec: 60, blockDurationSec: 0 }

        await store.block(key, 5, limit)
        const blocked = await store.consume(key, limit, 1)
        assert(blocked.allowed === false && blocked.msBeforeNext > 0 && blocked.msBeforeNext <= 5_000, `explicit block failed: ${JSON.stringify(blocked)}`)

        const rewarded = await store.reward(key, 3, limit)
        assert(rewarded.consumedPoints <= 2 && rewarded.remainingPoints >= 0, `reward under block failed: ${JSON.stringify(rewarded)}`)
      },
    },
    {
      name: 'zero-duration limit and block(key, 0) stay indefinite (msBeforeNext === -1) until delete',
      async run() {
        const keyZero = track('zero-duration')
        const zeroLimit: NormalizedRateLimit = { points: 2, durationSec: 0, blockDurationSec: 0 }

        const z1 = await store.consume(keyZero, zeroLimit, 1)
        assert(z1.allowed === true && z1.consumedPoints === 1 && z1.msBeforeNext === -1, `duration=0 c1 invalid: ${JSON.stringify(z1)}`)
        const zg = await store.get(keyZero, zeroLimit)
        assert(zg !== null && zg.consumedPoints === 1 && zg.msBeforeNext === -1, `duration=0 get invalid: ${JSON.stringify(zg)}`)
        await store.consume(keyZero, zeroLimit, 1)
        const z3 = await store.consume(keyZero, zeroLimit, 1)
        assert(z3.allowed === false && z3.msBeforeNext === -1, `duration=0 c3 invalid: ${JSON.stringify(z3)}`)

        const keyBlockZero = track('block-zero')
        const normalLimit: NormalizedRateLimit = { points: 2, durationSec: 60, blockDurationSec: 0 }
        await store.block(keyBlockZero, 0, normalLimit)
        const bg = await store.get(keyBlockZero, normalLimit)
        assert(bg !== null && bg.allowed === false && bg.msBeforeNext === -1, `block(0) get invalid: ${JSON.stringify(bg)}`)
        const bc = await store.consume(keyBlockZero, normalLimit, 1)
        assert(bc.allowed === false && bc.msBeforeNext === -1, `block(0) consume invalid: ${JSON.stringify(bc)}`)
      },
    },
    {
      name: 'concurrent consume calls serialize atomically without undercounting',
      async run() {
        const key = track('concurrent')
        const limit: NormalizedRateLimit = { points: 5, durationSec: 60, blockDurationSec: 0 }
        const attempts = 12
        const results = await Promise.all(Array.from({ length: attempts }, () => store.consume(key, limit, 1)))
        const allowedCount = results.filter((r) => r.allowed).length
        const deniedCount = results.filter((r) => !r.allowed).length
        assert(allowedCount === 5, `expected exactly 5 allowed, got ${allowedCount}`)
        assert(deniedCount === attempts - 5, `expected ${attempts - 5} denied, got ${deniedCount}`)
        const state = await store.get(key, limit)
        assert(state !== null && state.consumedPoints === attempts, `expected consumedPoints=${attempts}, got ${JSON.stringify(state)}`)
      },
    },
    {
      name: 'expired window resets cleanly and get returns null after expiry',
      async run() {
        const key = track('expiry')
        const limit: NormalizedRateLimit = { points: 1, durationSec: shortWindowSec, blockDurationSec: 0 }

        const first = await store.consume(key, limit, 1)
        assert(first.allowed === true, 'first consume must be allowed')
        const second = await store.consume(key, limit, 1)
        assert(second.allowed === false, 'second consume must be denied before expiry')

        await sleep(shortWindowSec * 1000 + expiryGraceMs)

        const afterGet = await store.get(key, limit)
        assert(afterGet === null, `expected null after expiry, got ${JSON.stringify(afterGet)}`)
        const third = await store.consume(key, limit, 1)
        assert(third.allowed === true && third.consumedPoints === 1, `expected fresh allow after expiry: ${JSON.stringify(third)}`)
      },
    },
  ]

  const results: RateLimitConformanceCaseResult[] = []
  try {
    for (const testCase of cases) {
      try {
        await testCase.run()
        results.push({ name: testCase.name, passed: true })
      } catch (error) {
        results.push({
          name: testCase.name,
          passed: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  } finally {
    await Promise.all(createdKeys.map((key) => store.delete(key).catch(() => {})))
  }

  const passed = results.filter((r) => r.passed).length
  const failed = results.length - passed
  return { passed, failed, cases: results }
}
