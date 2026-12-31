/** @jest-environment node */
import {
  acquireUntrustedAdmission,
  buildPublicRequestFingerprint,
  buildWebhookReferenceKey,
  buildWebhookVerificationFingerprint,
  chargeUnverifiedFailure,
  isEstablishedWebhookReference,
  markEstablishedWebhookReference,
  resetUntrustedAdmissionState,
  rewardUntrustedAdmission,
  type UntrustedAdmissionScope,
} from '../untrusted-webhook-admission'
import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'

type RateLimitConfig = { points: number; duration: number; keyPrefix?: string }

function createStatefulLimiter(trustProxyDepth = 0) {
  const counts = new Map<string, number>()
  const limiter = {
    trustProxyDepth,
    consume: jest.fn(async (key: string, config: RateLimitConfig) => {
      const bucketKey = `${config.keyPrefix ?? ''}:${key}`
      const nextCount = (counts.get(bucketKey) ?? 0) + 1
      counts.set(bucketKey, nextCount)
      const allowed = nextCount <= config.points
      return {
        allowed,
        remainingPoints: Math.max(0, config.points - nextCount),
        msBeforeNext: allowed ? 0 : config.duration * 1000,
        consumedPoints: nextCount,
      }
    }),
    get: jest.fn(async (key: string, config: RateLimitConfig) => {
      const bucketKey = `${config.keyPrefix ?? ''}:${key}`
      const consumed = counts.get(bucketKey)
      if (!consumed) return null
      const remainingPoints = Math.max(0, config.points - consumed)
      return {
        allowed: remainingPoints > 0,
        remainingPoints,
        msBeforeNext: remainingPoints > 0 ? 0 : config.duration * 1000,
        consumedPoints: consumed,
      }
    }),
    reward: jest.fn(async (key: string, points: number, config: RateLimitConfig) => {
      const bucketKey = `${config.keyPrefix ?? ''}:${key}`
      const nextCount = Math.max(0, (counts.get(bucketKey) ?? 0) - points)
      counts.set(bucketKey, nextCount)
      return {
        allowed: true,
        remainingPoints: Math.max(0, config.points - nextCount),
        msBeforeNext: 0,
        consumedPoints: nextCount,
      }
    }),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'rateLimiterService') return limiter
      throw new Error(`Unexpected token ${name}`)
    },
  }
  return { counts, limiter, container }
}

function makeScope(overrides: Partial<UntrustedAdmissionScope> = {}): UntrustedAdmissionScope {
  return {
    namespace: 'payment_gateways',
    scopeKey: 'stripe',
    unverifiedConfig: { points: 3, duration: 60, keyPrefix: 'test:unverified' },
    admissionConfig: { points: 2, duration: 10, keyPrefix: 'test:admission' },
    telemetryModule: 'payment_gateways',
    telemetryCode: 'payment_gateways.webhook_rate_limit_failed',
    maxConcurrentPerScope: 3,
    maxConcurrentUnderPressure: 1,
    maxConcurrentTotal: 4,
    ...overrides,
  }
}

describe('untrusted-webhook-admission', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('bypasses untrusted admission when a trusted client IP is present', async () => {
    const { limiter, container } = createStatefulLimiter(1)
    const req = new Request('http://localhost/webhook', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })

    const admission = await acquireUntrustedAdmission(container, req, makeScope(), 'fp-1')

    expect(admission.allowed).toBe(true)
    if (admission.allowed) {
      expect(admission.untrusted).toBe(false)
      expect(admission.consumedAdmissionToken).toBe(false)
      admission.release()
    }
    expect(limiter.consume).not.toHaveBeenCalled()
    expect(limiter.get).not.toHaveBeenCalled()
  })

  it('ignores volatile and spoofed proxy headers in verification fingerprints while keeping signature headers', () => {
    const fp1 = buildWebhookVerificationFingerprint('stripe', '{"id":"1"}', {
      'content-type': 'application/json',
      'x-forwarded-for': '198.51.100.1',
      'x-real-ip': '198.51.100.2',
      'user-agent': 'flood-bot/1',
      'x-request-id': 'req-1',
    })
    const fp2 = buildWebhookVerificationFingerprint('stripe', '{"id":"1"}', {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.99',
      'x-real-ip': '203.0.113.100',
      'user-agent': 'flood-bot/2',
      'x-request-id': 'req-2',
    })
    const fpSigned = buildWebhookVerificationFingerprint('stripe', '{"id":"1"}', {
      'content-type': 'application/json',
      'stripe-signature': 't=1,v1=valid',
    })

    expect(fp1).toBe(fp2)
    expect(fpSigned).not.toBe(fp1)
    expect(buildPublicRequestFingerprint('launch', ['ord-1', 'tok-a']))
      .not.toBe(buildPublicRequestFingerprint('launch', ['ord-1', 'tok-b']))
  })

  it('builds deterministic fixed-length reference keys without delimiter collisions', () => {
    const keyA = buildWebhookReferenceKey('stripe', ['sess_1', null])
    const keyB = buildWebhookReferenceKey('stripe', [null, 'sess_1'])
    const keyC = buildWebhookReferenceKey('stripe', ['a:b', null])
    const keyD = buildWebhookReferenceKey('stripe', ['a', 'b'])
    const keyOtherProvider = buildWebhookReferenceKey('tpay', ['sess_1', null])

    expect(keyA).toMatch(/^stripe:ref:[0-9a-f]{32}$/)
    expect(keyA).toBe(buildWebhookReferenceKey('stripe', ['sess_1', undefined]))
    expect(keyA).not.toBe(keyB)
    expect(keyC).not.toBe(keyD)
    expect(keyA).not.toBe(keyOtherProvider)
  })

  it('enforces shared concurrencyKey group caps while isolating exhausted per-reference caps', async () => {
    const { limiter, container } = createStatefulLimiter(0)
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })
    const refAScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['sess_a']),
      concurrencyKey: 'stripe',
      maxConcurrentPerScope: 3,
      maxConcurrentPerGroup: 3,
      maxConcurrentUnderPressure: 1,
      maxConcurrentTotal: 5,
    })
    const refBScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['sess_b']),
      concurrencyKey: 'stripe',
      maxConcurrentPerScope: 3,
      maxConcurrentPerGroup: 3,
      maxConcurrentUnderPressure: 1,
      maxConcurrentTotal: 5,
    })
    const otherProviderScope = makeScope({
      scopeKey: buildWebhookReferenceKey('tpay', ['sess_c']),
      concurrencyKey: 'tpay',
      maxConcurrentPerScope: 3,
      maxConcurrentPerGroup: 3,
      maxConcurrentUnderPressure: 1,
      maxConcurrentTotal: 5,
    })

    // Exhaust refA so refA is tightened to 1 concurrent slot, while stripe group still has 3 slots.
    for (let i = 0; i < 3; i += 1) {
      await chargeUnverifiedFailure(container, req(), refAScope, `bad-a-${i}`)
    }

    const a1 = await acquireUntrustedAdmission(container, req(), refAScope, 'novel-a-1')
    const a2 = await acquireUntrustedAdmission(container, req(), refAScope, 'novel-a-2')
    expect(a1.allowed).toBe(true)
    expect(a2.allowed).toBe(false)
    if (!a2.allowed) {
      expect(a2.response.status).toBe(429)
      expect(a2.response.headers.get('x-ratelimit-limit')).toBe('1')
    }

    // refB on the same provider still gets the remaining 2 slots in the group cap (3 total).
    const b1 = await acquireUntrustedAdmission(container, req(), refBScope, 'novel-b-1')
    const b2 = await acquireUntrustedAdmission(container, req(), refBScope, 'novel-b-2')
    const b3 = await acquireUntrustedAdmission(container, req(), refBScope, 'novel-b-3')
    expect(b1.allowed).toBe(true)
    expect(b2.allowed).toBe(true)
    expect(b3.allowed).toBe(false)
    if (!b3.allowed) {
      expect(b3.response.status).toBe(429)
      expect(b3.response.headers.get('x-ratelimit-limit')).toBe('3')
    }

    // Another provider remains isolated under its own concurrencyKey group.
    const c1 = await acquireUntrustedAdmission(container, req(), otherProviderScope, 'novel-c-1')
    expect(c1.allowed).toBe(true)

    if (a1.allowed) a1.release()
    if (b1.allowed) b1.release()
    if (b2.allowed) b2.release()
    if (c1.allowed) c1.release()
    resetUntrustedAdmissionState(limiter)
  })

  it('short-circuits replayed fingerprints from sharedNegativeScope without starving established references, while bounding rotating fresh unrecognized references', async () => {
    const { counts, limiter, container } = createStatefulLimiter(0)
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })
    const sharedScope = makeScope({
      scopeKey: 'stripe:provider',
      concurrencyKey: 'stripe',
      admissionConfig: { points: 2, duration: 10, keyPrefix: 'test:admission' },
    })
    const refValidScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['sess_valid']),
      concurrencyKey: 'stripe',
      sharedNegativeScope: sharedScope,
    })
    await markEstablishedWebhookReference('payment_gateways', refValidScope.scopeKey)

    for (let i = 0; i < 3; i += 1) {
      expect(await chargeUnverifiedFailure(container, req(), sharedScope, 'replayed-unknown-fp')).toBeNull()
    }

    // Replayed unknown fingerprint is rejected pre-DB via sharedNegativeScope.
    const replayed = await acquireUntrustedAdmission(container, req(), refValidScope, 'replayed-unknown-fp')
    expect(replayed.allowed).toBe(false)
    if (!replayed.allowed) {
      expect(replayed.response.status).toBe(429)
    }

    // Rotating fresh unrecognized references consume sharedScope's aggregate admission bucket (2 points) then reject pre-DB.
    for (let i = 0; i < 2; i += 1) {
      const freshUnknownScope = makeScope({
        scopeKey: buildWebhookReferenceKey('stripe', [`fresh_unknown_${i}`]),
        concurrencyKey: 'stripe',
        sharedNegativeScope: sharedScope,
      })
      const admitted = await acquireUntrustedAdmission(container, req(), freshUnknownScope, `fresh-fp-${i}`)
      expect(admitted.allowed).toBe(true)
      if (admitted.allowed) {
        expect(admitted.consumedAdmissionToken).toBe(true)
        admitted.release()
      }
    }
    const overflowUnknownScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['fresh_unknown_overflow']),
      concurrencyKey: 'stripe',
      sharedNegativeScope: sharedScope,
    })
    const blockedUnknown = await acquireUntrustedAdmission(container, req(), overflowUnknownScope, 'fresh-fp-overflow')
    expect(blockedUnknown.allowed).toBe(false)
    if (!blockedUnknown.allowed) {
      expect(blockedUnknown.response.status).toBe(429)
      expect(blockedUnknown.response.headers.get('x-ratelimit-limit')).toBe('2')
    }
    const admissionCountBeforeValid = counts.get('test:admission:stripe:provider')
    expect(admissionCountBeforeValid).toBe(3)

    // Established reference is NOT blocked by sharedScope exhaustion or drained unrecognized admission tokens.
    const valid = await acquireUntrustedAdmission(container, req(), refValidScope, 'genuine-signed-fp')
    expect(valid.allowed).toBe(true)
    if (valid.allowed) {
      expect(valid.consumedAdmissionToken).toBe(false)
      valid.release()
    }
    expect(counts.get('test:admission:stripe:provider')).toBe(admissionCountBeforeValid)
    resetUntrustedAdmissionState(limiter)
  })

  it('caps concurrent rotating unrecognized references below the provider group cap so established references retain slots', async () => {
    const { limiter, container } = createStatefulLimiter(0)
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })
    const sharedScope = makeScope({ scopeKey: 'stripe:provider', concurrencyKey: 'stripe' })
    const makeRefScope = (ref: string) => makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', [ref]),
      concurrencyKey: 'stripe',
      maxConcurrentPerScope: 2,
      maxConcurrentPerGroup: 5,
      maxConcurrentUnderPressure: 1,
      maxConcurrentUnderPressurePerGroup: 2,
      maxConcurrentUnrecognizedPerGroup: 2,
      maxConcurrentTotal: 10,
      sharedNegativeScope: sharedScope,
    })

    const established1 = makeRefScope('sess_est_1')
    const established2 = makeRefScope('sess_est_2')
    const established3 = makeRefScope('sess_est_3')
    await markEstablishedWebhookReference('payment_gateways', established1.scopeKey)
    await markEstablishedWebhookReference('payment_gateways', established2.scopeKey)
    await markEstablishedWebhookReference('payment_gateways', established3.scopeKey)

    // 3 concurrent rotating fresh unrecognized references: only 2 admitted, 3rd rejected pre-DB.
    const u1 = await acquireUntrustedAdmission(container, req(), makeRefScope('rot_1'), 'fp-1')
    const u2 = await acquireUntrustedAdmission(container, req(), makeRefScope('rot_2'), 'fp-2')
    const u3 = await acquireUntrustedAdmission(container, req(), makeRefScope('rot_3'), 'fp-3')
    expect(u1.allowed).toBe(true)
    expect(u2.allowed).toBe(true)
    expect(u3.allowed).toBe(false)
    if (!u3.allowed) {
      expect(u3.response.status).toBe(429)
      expect(u3.response.headers.get('x-ratelimit-limit')).toBe('2')
    }

    // Established references still acquire the remaining 3 slots (2 + 3 = 5 group cap).
    const e1 = await acquireUntrustedAdmission(container, req(), established1, 'e1')
    const e2 = await acquireUntrustedAdmission(container, req(), established2, 'e2')
    const e3 = await acquireUntrustedAdmission(container, req(), established3, 'e3')
    expect(e1.allowed).toBe(true)
    expect(e2.allowed).toBe(true)
    expect(e3.allowed).toBe(true)

    if (u1.allowed) u1.release()
    if (u2.allowed) u2.release()
    if (e1.allowed) e1.release()
    if (e2.allowed) e2.release()
    if (e3.allowed) e3.release()
    resetUntrustedAdmissionState(limiter)
  })

  it('refunds sharedNegativeScope admission tokens when a cold unrecognized callback verifies and shares established references via cache across tenant contexts', async () => {
    const { counts, limiter } = createStatefulLimiter(0)
    const cache = createCacheService({ strategy: 'memory' })
    const container = {
      hasRegistration: (name: string) => name === 'rateLimiterService' || name === 'cache',
      resolve: (name: string) => {
        if (name === 'rateLimiterService') return limiter
        if (name === 'cache') return cache
        throw new Error(`Unexpected token ${name}`)
      },
    }
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })
    const sharedScope = makeScope({
      scopeKey: 'stripe:provider',
      concurrencyKey: 'stripe',
      admissionConfig: { points: 2, duration: 10, keyPrefix: 'test:admission' },
    })
    const coldScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['sess_cold_valid']),
      concurrencyKey: 'stripe',
      sharedNegativeScope: sharedScope,
    })

    for (let i = 0; i < 3; i += 1) {
      expect(await chargeUnverifiedFailure(container, req(), sharedScope, `bad-${i}`)).toBeNull()
    }

    // Cold valid callback enters via unrecognized lane, consumes shared admission token, then refunds on verification.
    const cold = await acquireUntrustedAdmission(container, req(), coldScope, 'cold-signed')
    expect(cold.allowed).toBe(true)
    expect(counts.get('test:admission:stripe:provider')).toBe(1)
    if (cold.allowed) {
      expect(cold.consumedAdmissionToken).toBe(true)
      cold.release()
      await rewardUntrustedAdmission(container, coldScope, cold)
    }
    expect(counts.get('test:admission:stripe:provider')).toBe(0)

    // Registering inside an authenticated tenant context is readable from unauthenticated webhook context (tenant: null).
    const crossPodScopeKey = buildWebhookReferenceKey('stripe', ['sess_cross_pod'])
    await runWithCacheTenant('tenant-123', () =>
      markEstablishedWebhookReference('payment_gateways', crossPodScopeKey, { cache }),
    )
    // Clear local in-process map to simulate a different pod reading from shared cache.
    resetUntrustedAdmissionState(limiter)
    const recognized = await runWithCacheTenant(null, () =>
      isEstablishedWebhookReference('payment_gateways', crossPodScopeKey, { container }),
    )
    expect(recognized).toBe(true)
    resetUntrustedAdmissionState(limiter)
  })

  it('defers backing rate-limiter writes until promoteAfterFailures is reached and avoids cold remote get()', async () => {
    const { counts, limiter, container } = createStatefulLimiter(0)
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })
    const sharedScope = makeScope({ scopeKey: 'stripe:provider', concurrencyKey: 'stripe' })
    const promotedScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['sess_promoted']),
      concurrencyKey: 'stripe',
      unverifiedConfig: { points: 5, duration: 60, keyPrefix: 'test:unverified' },
      promoteAfterFailures: 3,
      sharedNegativeScope: sharedScope,
    })

    // Cold genuine established callback skips remote get() while untracked and sharedScope is not locally exhausted.
    await markEstablishedWebhookReference('payment_gateways', promotedScope.scopeKey)
    const cold = await acquireUntrustedAdmission(container, req(), promotedScope, 'cold-valid')
    expect(cold.allowed).toBe(true)
    if (cold.allowed) cold.release()
    expect(limiter.get).not.toHaveBeenCalled()

    // Strikes 1 and 2 stay in-process only (zero backing limiter keys created).
    expect(await chargeUnverifiedFailure(container, req(), promotedScope, 'fp-1')).toBeNull()
    expect(await chargeUnverifiedFailure(container, req(), promotedScope, 'fp-2')).toBeNull()
    expect(counts.size).toBe(0)

    // Strike 3 promotes to the backing limiter with 3 points consumed.
    expect(await chargeUnverifiedFailure(container, req(), promotedScope, 'fp-3')).toBeNull()
    expect(counts.get(`test:unverified:${promotedScope.scopeKey}`)).toBe(3)

    // Strikes 4 and 5 reach points=5 and mark exhausted; strike 6 returns 429.
    expect(await chargeUnverifiedFailure(container, req(), promotedScope, 'fp-4')).toBeNull()
    expect(await chargeUnverifiedFailure(container, req(), promotedScope, 'fp-5')).toBeNull()
    const throttled = await chargeUnverifiedFailure(container, req(), promotedScope, 'fp-6')
    expect(throttled?.status).toBe(429)

    // Once sharedScope is locally exhausted, rotating fresh unrecognized references must NOT issue
    // remote per-reference limiter.get() lookups before hitting shared admission/concurrency caps.
    for (let i = 0; i < 3; i += 1) {
      await chargeUnverifiedFailure(container, req(), sharedScope, `shared-bad-${i}`)
    }
    limiter.get.mockClear()
    const rotatingScope = makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', ['sess_rotating_untracked']),
      concurrencyKey: 'stripe',
      promoteAfterFailures: 3,
      sharedNegativeScope: sharedScope,
    })
    const rotatingRes = await acquireUntrustedAdmission(container, req(), rotatingScope, 'rot-fp')
    expect(rotatingRes.allowed).toBe(true)
    if (rotatingRes.allowed) rotatingRes.release()
    expect(limiter.get).not.toHaveBeenCalledWith(rotatingScope.scopeKey, rotatingScope.unverifiedConfig)
    resetUntrustedAdmissionState(limiter)
  })

  it('caps combined in-flight exhausted references per concurrencyKey group so non-exhausted references keep slots', async () => {
    const { limiter, container } = createStatefulLimiter(0)
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })
    const makeRefScope = (ref: string) => makeScope({
      scopeKey: buildWebhookReferenceKey('stripe', [ref]),
      concurrencyKey: 'stripe',
      maxConcurrentPerScope: 2,
      maxConcurrentPerGroup: 5,
      maxConcurrentUnderPressure: 1,
      maxConcurrentUnderPressurePerGroup: 2,
      maxConcurrentTotal: 10,
    })

    const ref1 = makeRefScope('flood_1')
    const ref2 = makeRefScope('flood_2')
    const ref3 = makeRefScope('flood_3')
    const refGenuine = makeRefScope('genuine_1')

    for (const scope of [ref1, ref2, ref3]) {
      for (let i = 0; i < 3; i += 1) {
        await chargeUnverifiedFailure(container, req(), scope, `bad-${scope.scopeKey}-${i}`)
      }
    }

    const r1 = await acquireUntrustedAdmission(container, req(), ref1, 'n1')
    const r2 = await acquireUntrustedAdmission(container, req(), ref2, 'n2')
    const r3 = await acquireUntrustedAdmission(container, req(), ref3, 'n3')

    expect(r1.allowed).toBe(true)
    expect(r2.allowed).toBe(true)
    expect(r3.allowed).toBe(false)
    if (!r3.allowed) {
      expect(r3.response.status).toBe(429)
      expect(r3.response.headers.get('x-ratelimit-limit')).toBe('2')
    }

    // Genuine non-exhausted reference still acquires remaining group slots (2 of 5 used by exhausted refs).
    const g1 = await acquireUntrustedAdmission(container, req(), refGenuine, 'g1')
    const g2 = await acquireUntrustedAdmission(container, req(), refGenuine, 'g2')
    expect(g1.allowed).toBe(true)
    expect(g2.allowed).toBe(true)

    if (r1.allowed) r1.release()
    if (r2.allowed) r2.release()
    if (g1.allowed) g1.release()
    if (g2.allowed) g2.release()
    resetUntrustedAdmissionState(limiter)
  })

  it('enforces bounded per-scope and global concurrency before verification and releases slots', async () => {
    const { limiter, container } = createStatefulLimiter(0)
    const stripeScope = makeScope({ scopeKey: 'stripe', maxConcurrentPerScope: 2, maxConcurrentTotal: 3 })
    const tpayScope = makeScope({ scopeKey: 'tpay', maxConcurrentPerScope: 2, maxConcurrentTotal: 3 })
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })

    const s1 = await acquireUntrustedAdmission(container, req(), stripeScope, 'a')
    const s2 = await acquireUntrustedAdmission(container, req(), stripeScope, 'b')
    const s3 = await acquireUntrustedAdmission(container, req(), stripeScope, 'c')

    expect(s1.allowed).toBe(true)
    expect(s2.allowed).toBe(true)
    expect(s3.allowed).toBe(false)
    if (!s3.allowed) {
      expect(s3.response.status).toBe(429)
      expect(s3.response.headers.get('retry-after')).toBe('1')
      expect(s3.response.headers.get('x-ratelimit-limit')).toBe('2')
    }

    // Another provider stays isolated until the global cap (3) is reached.
    const t1 = await acquireUntrustedAdmission(container, req(), tpayScope, 'd')
    const t2 = await acquireUntrustedAdmission(container, req(), tpayScope, 'e')
    expect(t1.allowed).toBe(true)
    expect(t2.allowed).toBe(false)

    // Releasing a slot restores capacity.
    if (s1.allowed) s1.release()
    const s4 = await acquireUntrustedAdmission(container, req(), stripeScope, 'f')
    expect(s4.allowed).toBe(true)

    if (s2.allowed) s2.release()
    if (t1.allowed) t1.release()
    if (s4.allowed) s4.release()
    resetUntrustedAdmissionState(limiter)
  })

  it('short-circuits replayed invalid fingerprints under exhaustion without consuming admission tokens, bounds novel invalid traffic, and refunds verified callbacks', async () => {
    const { counts, container } = createStatefulLimiter(0)
    const scope = makeScope()
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })

    // Exhaust unverified bucket (3 failures) with one repeated invalid fingerprint.
    for (let i = 0; i < 3; i += 1) {
      const res = await chargeUnverifiedFailure(container, req(), scope, 'invalid-fp')
      expect(res).toBeNull()
    }

    // Replayed invalid fingerprint is rejected immediately without consuming admission tokens.
    const replayed = await acquireUntrustedAdmission(container, req(), scope, 'invalid-fp')
    expect(replayed.allowed).toBe(false)
    if (!replayed.allowed) {
      expect(replayed.response.status).toBe(429)
      expect(replayed.response.headers.get('x-ratelimit-limit')).toBe('3')
    }
    expect(counts.get('test:admission:stripe') ?? 0).toBe(0)

    // Under-pressure concurrency is tightened to 1.
    const valid1 = await acquireUntrustedAdmission(container, req(), scope, 'valid-fp-1')
    expect(valid1.allowed).toBe(true)
    const concurrent2 = await acquireUntrustedAdmission(container, req(), scope, 'valid-fp-2')
    expect(concurrent2.allowed).toBe(false)
    if (valid1.allowed) {
      valid1.release()
      await rewardUntrustedAdmission(container, scope, valid1)
    }
    expect(counts.get('test:admission:stripe')).toBe(0)

    // Novel invalid fingerprints consume the bounded admission bucket (2 points) then reject pre-DB.
    for (let i = 0; i < 2; i += 1) {
      const novel = await acquireUntrustedAdmission(container, req(), scope, `novel-invalid-${i}`)
      expect(novel.allowed).toBe(true)
      if (novel.allowed) novel.release()
    }
    const boundedOut = await acquireUntrustedAdmission(container, req(), scope, 'novel-invalid-overflow')
    expect(boundedOut.allowed).toBe(false)
    if (!boundedOut.allowed) {
      expect(boundedOut.response.status).toBe(429)
      expect(boundedOut.response.headers.get('x-ratelimit-limit')).toBe('2')
    }
  })

  it('detects exhaustion from a shared limiter via get() even with cold local state', async () => {
    const { counts, limiter, container } = createStatefulLimiter(0)
    const scope = makeScope()
    counts.set('test:unverified:stripe', 3)
    counts.set('test:admission:stripe', 2)

    const result = await acquireUntrustedAdmission(
      container,
      new Request('http://localhost/webhook', { method: 'POST' }),
      scope,
      'cold-instance-fp',
    )

    expect(limiter.get).toHaveBeenCalledWith('stripe', scope.unverifiedConfig)
    expect(result.allowed).toBe(false)
    if (!result.allowed) {
      expect(result.response.status).toBe(429)
    }
  })

  it('fails open and reports sanitized telemetry when limiter operations throw', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const throwingLimiter = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => {
        throw new Error('redis down')
      }),
      get: jest.fn(async () => {
        throw new Error('redis down')
      }),
      reward: jest.fn(async () => {
        throw new Error('redis down')
      }),
    }
    const container = { resolve: () => throwingLimiter }
    const scope = makeScope()
    const req = new Request('http://localhost/webhook', { method: 'POST' })

    const admission = await acquireUntrustedAdmission(container, req, scope, 'fp')
    expect(admission.allowed).toBe(true)
    if (admission.allowed) admission.release()

    const unverifiedRes = await chargeUnverifiedFailure(container, req, scope, 'fp')
    expect(unverifiedRes).toBeNull()
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'payment_gateways',
      code: 'payment_gateways.webhook_rate_limit_failed',
    })
  })

  it('stays fail-open even when the telemetry sink itself throws', async () => {
    registerTelemetryRuntime({
      reportError: () => {
        throw new Error('telemetry sink down')
      },
    } as unknown as TelemetryRuntime)
    const throwingLimiter = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => {
        throw new Error('redis down')
      }),
      get: jest.fn(async () => {
        throw new Error('redis down')
      }),
      reward: jest.fn(async () => {
        throw new Error('redis down')
      }),
    }
    const container = { resolve: () => throwingLimiter }
    const scope = makeScope()
    const req = new Request('http://localhost/webhook', { method: 'POST' })

    const admission = await acquireUntrustedAdmission(container, req, scope, 'fp')
    expect(admission.allowed).toBe(true)
    if (admission.allowed) admission.release()

    const unverifiedRes = await chargeUnverifiedFailure(container, req, scope, 'fp')
    expect(unverifiedRes).toBeNull()
  })

  it('shares admission state via globalThis across isolated module instances', async () => {
    const { limiter, container } = createStatefulLimiter(0)
    const scopeA = makeScope({ scopeKey: 'stripe', maxConcurrentPerScope: 2, maxConcurrentTotal: 2 })
    const scopeB = makeScope({ namespace: 'gateway_autopay', scopeKey: 'launch', maxConcurrentPerScope: 2, maxConcurrentTotal: 2 })
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })

    let secondModule: typeof import('../untrusted-webhook-admission') | undefined
    jest.isolateModules(() => {
      secondModule = require('../untrusted-webhook-admission') as typeof import('../untrusted-webhook-admission')
    })
    expect(secondModule).toBeDefined()

    const first = await acquireUntrustedAdmission(container, req(), scopeA, 'fp-a')
    const second = await secondModule!.acquireUntrustedAdmission(container, req(), scopeB, 'fp-b')
    const third = await secondModule!.acquireUntrustedAdmission(container, req(), scopeB, 'fp-c')

    expect(first.allowed).toBe(true)
    expect(second.allowed).toBe(true)
    expect(third.allowed).toBe(false)

    if (first.allowed) first.release()
    if (second.allowed) second.release()
    secondModule!.resetUntrustedAdmissionState(limiter)
  })

  it('works end-to-end with a real memory RateLimiterService including reward() and get()', async () => {
    const realLimiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'untrusted-admission-real',
      trustProxyDepth: 0,
    })
    const container = {
      resolve: (name: string) => {
        if (name === 'rateLimiterService') return realLimiter
        throw new Error(`Unexpected token ${name}`)
      },
    }
    const scope = makeScope({
      scopeKey: 'stripe_real',
      unverifiedConfig: { points: 3, duration: 60, keyPrefix: 'real:unverified' },
      admissionConfig: { points: 2, duration: 10, keyPrefix: 'real:admission' },
    })
    const req = () => new Request('http://localhost/webhook', { method: 'POST' })

    try {
      for (let i = 0; i < 3; i += 1) {
        expect(await chargeUnverifiedFailure(container, req(), scope, 'bad-fp')).toBeNull()
      }

      // Repeated bad fingerprint is short-circuited with 429 before admission.
      const replayed = await acquireUntrustedAdmission(container, req(), scope, 'bad-fp')
      expect(replayed.allowed).toBe(false)
      if (!replayed.allowed) expect(replayed.response.status).toBe(429)

      // 5 consecutive valid callbacks all succeed because reward() refunds each admission token.
      for (let i = 0; i < 5; i += 1) {
        const valid = await acquireUntrustedAdmission(container, req(), scope, `valid-fp-${i}`)
        expect(valid.allowed).toBe(true)
        if (valid.allowed) {
          expect(valid.consumedAdmissionToken).toBe(true)
          valid.release()
          await rewardUntrustedAdmission(container, scope, valid)
        }
      }

      // 2 novel invalid probes exhaust the admission bucket; the 3rd is rejected pre-DB.
      for (let i = 0; i < 2; i += 1) {
        const novel = await acquireUntrustedAdmission(container, req(), scope, `novel-bad-${i}`)
        expect(novel.allowed).toBe(true)
        if (novel.allowed) novel.release()
      }
      const rejected = await acquireUntrustedAdmission(container, req(), scope, 'novel-bad-3')
      expect(rejected.allowed).toBe(false)
      if (!rejected.allowed) {
        expect(rejected.response.status).toBe(429)
        expect(rejected.response.headers.get('x-ratelimit-limit')).toBe('2')
      }
    } finally {
      resetUntrustedAdmissionState(realLimiter)
      await realLimiter.destroy()
    }
  })
})
