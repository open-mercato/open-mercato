const mockCryptoCounters = {
  createHash: 0,
  createHmac: 0,
}

jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto')
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      mockCryptoCounters.createHash += 1
      return actual.createHash(...args)
    },
    createHmac: (...args: Parameters<typeof actual.createHmac>) => {
      mockCryptoCounters.createHmac += 1
      return actual.createHmac(...args)
    },
  }
})

import * as nodeCrypto from 'node:crypto'
import {
  recordTelemetryRateLimitEvent,
  registerTelemetryMetricObserver,
  registerTelemetryRateLimitObserver,
  resetTelemetryObserversForTests,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { startApmRuntime, stopApmRuntime } from '../bootstrap'
import { ApmCollector, countPayloadEvents, estimatePayloadBytes } from '../lib/collector'
import { loadApmConfig } from '../lib/config'
import { ApmFlusher } from '../lib/flusher'
import {
  createEmptyHll,
  decodeHllBytea,
  estimateHllCardinality,
  Hll64,
  mergeHll,
  sipHash24,
  sipHash24_128Hex,
} from '../lib/hll'
import {
  formatClientHint,
  normalizeClientKey,
  RateLimitOverrunAggregator,
  RL_SHED_BUCKET_SENTINEL,
  RL_TAIL_OFFENDER_SENTINEL,
  RL_UNSCOPED_SENTINEL,
} from '../lib/rateLimitCollector'
import {
  buildResolvedRateLimitHashKey,
  resolveRateLimitHashKey,
} from '../lib/rateLimitHashKey'
import type { ApmStorage, ApmWindowPayload } from '../lib/storage/types'

function createMockStorage(options?: {
  writeDelayMs?: number
  onWrite?: (payload: ApmWindowPayload) => Promise<void> | void
}): ApmStorage {
  return {
    getIsolationState: () => 'ready',
    hasSharedClusterWarning: () => false,
    isClusterIdentityVerified: () => true,
    verifyIsolation: async () => ({
      ok: true,
      sharedClusterWarning: false,
      clusterIdentity: 'distinct',
      clusterIdentityVerified: true,
    }),
    migrate: async () => ({ appliedVersions: [], lockAcquired: true }),
    writeWindow: async (payload) => {
      if (options?.onWrite) await options.onWrite(payload)
      return { conflictDroppedRows: 0 }
    },
    upsertHeartbeat: async () => undefined,
    markInstanceStopped: async () => undefined,
    runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
    probe: async () => ({
      configured: true,
      ok: true,
      latencyMs: 1,
      isolationState: 'ready',
      clusterIdentityVerified: true,
      partitionHorizonDays: 3,
    }),
    queryOverview: async () => {
      throw new Error('not implemented')
    },
    close: async () => undefined,
  }
}

describe('Enterprise APM Phase 2: HLL, SipHash, key normalization, Space-Saving soak & priority shedding', () => {
  afterEach(async () => {
    await stopApmRuntime()
    resetTelemetryObserversForTests()
    jest.restoreAllMocks()
  })

  describe('SipHash-2-4 & 64-byte HLL', () => {
    it('matches the official SipHash-2-4 test vector 0xa129ca6149be45e5', () => {
      const key = Uint8Array.from({ length: 16 }, (_, i) => i)
      const msg = Uint8Array.from({ length: 15 }, (_, i) => i)
      expect(sipHash24(key, msg)).toBe(0xa129ca6149be45e5n)
      expect(sipHash24_128Hex(key, msg)).toMatch(/^[0-9a-f]{32}$/)
    })

    it('estimates small & large cardinalities and merges accurately across pods', () => {
      const resolved = buildResolvedRateLimitHashKey('0123456789abcdef0123456789abcdef', 'env')
      const podA = new Hll64()
      const podB = new Hll64()

      // Empty HLL is strictly 0
      expect(estimateHllCardinality(createEmptyHll())).toBe(0)

      // 10 distinct clients across podA (0..6) and podB (5..9) -> union = 10
      for (let i = 0; i < 7; i += 1) podA.addKeyed(resolved.sipHashSubkey, `ip:198.51.100.${i}`)
      for (let i = 5; i < 10; i += 1) podB.addKeyed(resolved.sipHashSubkey, `ip:198.51.100.${i}`)
      const mergedSmall = mergeHll(podA.toBuffer(), podB.toBuffer())
      const estSmall = estimateHllCardinality(mergedSmall)
      expect(estSmall).toBeGreaterThanOrEqual(7)
      expect(estSmall).toBeLessThanOrEqual(14)

      // 5,000 distinct clients split across two pods
      const bigA = new Hll64()
      const bigB = new Hll64()
      for (let i = 0; i < 3000; i += 1) bigA.addKeyed(resolved.sipHashSubkey, `ip:10.${(i >> 8) & 255}.${i & 255}.1`)
      for (let i = 2000; i < 5000; i += 1) bigB.addKeyed(resolved.sipHashSubkey, `ip:10.${(i >> 8) & 255}.${i & 255}.1`)
      const mergedBig = mergeHll(bigA.toBuffer(), bigB.toBuffer())
      const decodedHex = decodeHllBytea(`\\x${Buffer.from(mergedBig).toString('hex')}`)
      const estBig = estimateHllCardinality(decodedHex)
      expect(estBig).toBeGreaterThan(3_200)
      expect(estBig).toBeLessThan(7_000)
    })
  })

  describe('normalizeClientKey & formatClientHint (all repo key grammars)', () => {
    const subkey = buildResolvedRateLimitHashKey('a'.repeat(32), 'env').sipHashSubkey
    const sha64 = 'a'.repeat(64)
    const sampleUuid = '11111111-2222-4333-8444-555555555555'

    const ipCases: Array<{ label: string; raw: string; hint?: 'ip' | 'unknown'; expectedIp: string; expectedVer: 4 | 6 }> = [
      { label: 'bare IPv4', raw: '203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'IPv4-mapped IPv6', raw: '::ffff:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'IPv4 with email SHA-256 suffix', raw: `203.0.113.42:${sha64}`, expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'IPv6 with email SHA-256 suffix', raw: `2001:db8:abcd::1:${sha64}`, expectedIp: '2001:db8:abcd::1', expectedVer: 6 },
      { label: 'bracketed IPv6', raw: '[2001:db8:abcd::1]', expectedIp: '2001:db8:abcd::1', expectedVer: 6 },
      { label: 'identifier: prefix', raw: 'identifier:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'client: prefix', raw: 'client:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'ip: prefix', raw: 'ip:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'discovery: prefix', raw: 'discovery:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'webhook <endpointId>:ip:<ip>', raw: `${sampleUuid}:ip:203.0.113.42`, expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'checkout <ns>:ip:<ipv6>', raw: 'checkout:ip:2001:db8:abcd::1', expectedIp: '2001:db8:abcd::1', expectedVer: 6 },
      { label: 'forms <resource>:client:<ip>', raw: 'lead-form:client:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'privacy <uuid>:<ip>', raw: `${sampleUuid}:203.0.113.42`, expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'provider <provider>:<ip>', raw: 'stripe:203.0.113.42', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'ecommerce <ip>:<uuid>', raw: `203.0.113.42:${sampleUuid}`, expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'ecommerce <ip>:<storeId>', raw: '203.0.113.42:store-eu-1', expectedIp: '203.0.113.42', expectedVer: 4 },
      { label: 'fast-path clientKindHint=ip', raw: '::ffff:203.0.113.42', hint: 'ip', expectedIp: '203.0.113.42', expectedVer: 4 },
    ]

    it.each(ipCases)('collapses $label to canonical IP $expectedIp', ({ raw, hint, expectedIp, expectedVer }) => {
      const norm = normalizeClientKey(raw, hint, subkey)
      expect(norm.clientKind).toBe('ip')
      expect(norm.normalizedIp).toBe(expectedIp)
      expect(norm.canonicalKey).toBe(`ip:${expectedIp}`)
      expect(norm.ipVersion).toBe(expectedVer)
    })

    it('classifies non-IP keys, folds >256-char keys via SipHash-2-4-128, and respects clientHint modes', () => {
      expect(normalizeClientKey('global', undefined, subkey).clientKind).toBe('fallback')
      expect(normalizeClientKey(null, undefined, subkey).clientKind).toBe('fallback')
      expect(normalizeClientKey(`actor:${sampleUuid}:user-1`, undefined, subkey).clientKind).toBe('user')
      expect(normalizeClientKey('api_key:omk_12345678', undefined, subkey).clientKind).toBe('api_key')
      expect(normalizeClientKey('omk_deadbeef_secret_rest', undefined, subkey)).toMatchObject({
        clientKind: 'api_key',
        canonicalKey: 'api_key:omk_deadbeef',
      })
      expect(normalizeClientKey(`tenant:${sampleUuid}`, undefined, subkey).clientKind).toBe('tenant')

      const huge = 'secret-email@example.com:' + 'x'.repeat(300)
      const folded = normalizeClientKey(huge, undefined, subkey)
      expect(folded.clientKind).toBe('other')
      expect(folded.canonicalKey).toMatch(/^opaque:[0-9a-f]{32}$/)
      expect(folded.canonicalKey).not.toContain('secret-email')

      // Default off -> always null
      expect(formatClientHint('ip', '203.0.113.42', 4, 'off')).toBeNull()
      expect(formatClientHint('ip', '2001:db8:abcd::1', 6, 'off')).toBeNull()
      expect(formatClientHint('other', null, undefined, 'off')).toBeNull()

      // Opt-in masked -> /24, /48, fixed enum labels (zero echoed substrings)
      expect(formatClientHint('ip', '203.0.113.42', 4, 'masked')).toBe('203.0.113.0/24')
      expect(formatClientHint('ip', '2001:db8:abcd::1', 6, 'masked')).toBe('2001:db8:abcd::/48')
      expect(formatClientHint('user', null, undefined, 'masked')).toBe('actor:user')
      expect(formatClientHint('api_key', null, undefined, 'masked')).toBe('actor:api_key')
      expect(formatClientHint('tenant', null, undefined, 'masked')).toBe('scope:tenant')
      expect(formatClientHint('fallback', null, undefined, 'masked')).toBe('anonymous:fallback')
      expect(formatClientHint('other', null, undefined, 'masked')).toBe('custom:opaque')
    })
  })

  describe('100k-event ordered adversarial DDoS soak (zero hot-path crypto, <= 1.5 MB RAM, <= 162 rows/min)', () => {
    it('retains a late-arriving heavy hitter at rank #1 after 50,000 spoofed IPs with zero hot-path crypto and exact count conservation', async () => {
      const config = loadApmConfig({
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_RL_HASH_KEY: '0123456789abcdef0123456789abcdef',
      })
      const hashKey = (await resolveRateLimitHashKey({ config }))!
      expect(hashKey.source).toBe('env')

      const baseMs = Date.parse('2026-12-24T12:00:00.000Z')
      let nowMs = baseMs
      const collector = new ApmCollector({
        config,
        role: 'server',
        hostname: 'soak-pod',
        pid: 1,
        bootId8: 'deadbeef',
        now: () => nowMs,
        initialRlHashKey: hashKey,
      })

      // Register BOTH metric observer AND rate-limit observer (matching live runtime)
      const unregMetric = registerTelemetryMetricObserver((point) => collector.recordMetric(point))
      const unregRl = registerTelemetryRateLimitObserver((event) => collector.recordRateLimit(event))

      mockCryptoCounters.createHash = 0
      mockCryptoCounters.createHmac = 0

      const heavyHitterIp = '198.51.100.250'
      const emailSuffix = 'b'.repeat(64)

      try {
        // Phase A: 50,000 distinct spoofed IPs arrive FIRST (adversarial slot-poisoning order)
        for (let i = 0; i < 50_000; i += 1) {
          const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`
          recordTelemetryRateLimitEvent({
            outcome: i % 100 === 0 ? 'fail_closed_503' : 'limited_429',
            source: 'store',
            policyKey: 'login_ip',
            route: '/auth/login',
            method: 'POST',
            moduleId: 'auth',
            clientKey: `${ip}:${emailSuffix}`,
            clientKindHint: 'ip',
            retryAfterSec: 60,
          })
        }

        // Phase B: 40,000 more distributed hits across 200 routes (exceeding 128 bucket cap -> triggers __other__)
        for (let i = 0; i < 40_000; i += 1) {
          const ip = `172.16.${(i >> 8) & 255}.${i & 255}`
          recordTelemetryRateLimitEvent({
            outcome: 'limited_429',
            source: 'store',
            policyKey: `api_route_${i % 160}`,
            route: `/api/r/${i % 160}`,
            method: 'GET',
            moduleId: 'catalog',
            clientKey: `ip:${ip}`,
            clientKindHint: 'unknown',
          })
        }

        // Phase C: Late-arriving dominant attacker (10,000 hits = 10% share > 3.91% threshold)
        // Mixing compound key grammars for the exact same IP!
        for (let i = 0; i < 10_000; i += 1) {
          const keyVariant =
            i % 3 === 0
              ? `::ffff:${heavyHitterIp}`
              : i % 3 === 1
                ? `${heavyHitterIp}:${emailSuffix}`
                : `stripe:${heavyHitterIp}`
          recordTelemetryRateLimitEvent({
            outcome: i < 50 ? 'fail_closed_503' : 'limited_429',
            source: 'store',
            policyKey: 'login_ip',
            route: '/auth/login',
            method: 'POST',
            moduleId: 'auth',
            clientKey: keyVariant,
            clientKindHint: 'unknown',
          })
        }

        // ZERO hot-path SHA-256 / HMAC calls across all 100,000 events (even with APM metric observer active!)
        expect(mockCryptoCounters.createHash).toBe(0)
        expect(mockCryptoCounters.createHmac).toBe(0)

        // Memory strictly <= 1.5 MB
        const estMem = collector.estimateActiveMemoryBytes()
        expect(estMem).toBeLessThanOrEqual(1.5 * 1024 * 1024)

        nowMs = baseMs + 60_000
        const sealed = collector.rotate(baseMs)
        expect(sealed).not.toBeNull()
        const payload = await collector.serializeSealedWindow(sealed!)

        // Flush-time HMAC ran AT MOST K (32) times
        expect(mockCryptoCounters.createHmac).toBeLessThanOrEqual(config.rlTopOffenders)

        const rlBuckets = payload.rlBuckets ?? []
        const rlOffenders = payload.rlOffenders ?? []

        // Hard row budget: <= 129 buckets + <= 33 offenders = <= 162 rows/pod/min
        expect(rlBuckets.length).toBeLessThanOrEqual(129)
        expect(rlOffenders.length).toBeLessThanOrEqual(33)
        expect(rlBuckets.length + rlOffenders.length).toBeLessThanOrEqual(162)

        // Exact bucket total conservation (500 + 50 = 550 fail_closed_503; 99,450 limited_429)
        const sumBucket429 = rlBuckets.reduce((acc, b) => acc + b.limited429Count, 0)
        const sumBucket503 = rlBuckets.reduce((acc, b) => acc + b.failClosed503Count, 0)
        expect(sumBucket429).toBe(99_450)
        expect(sumBucket503).toBe(550)

        // Exact offender + __tail__ count conservation
        const sumOffender429 = rlOffenders.reduce((acc, o) => acc + o.limited429Count, 0)
        const sumOffender503 = rlOffenders.reduce((acc, o) => acc + o.failClosed503Count, 0)
        expect(sumOffender429).toBe(99_450)
        expect(sumOffender503).toBe(550)

        // Late-arriving heavy hitter is retained at rank #1!
        const expectedHash = nodeCrypto
          .createHmac('sha256', hashKey.secret)
          .update(`ip:${heavyHitterIp}`)
          .digest('hex')
          .slice(0, 16)
        expect(rlOffenders[0]?.clientHash).toBe(expectedHash)
        expect(rlOffenders[0]?.clientKind).toBe('ip')
        expect(rlOffenders[0]?.clientHint).toBeNull()
        expect(rlOffenders[0]?.topRouteKey).toBe('POST /auth/login')
        expect(rlOffenders[0]?.limited429Count).toBeGreaterThanOrEqual(9_950)
        expect(rlOffenders[0]?.estError).toBeLessThanOrEqual(Math.floor(100_000 / 128))

        // Tail sentinel uses exact sentinel columns
        const tailRow = rlOffenders.find((o) => o.clientHash === RL_TAIL_OFFENDER_SENTINEL)
        expect(tailRow).toBeDefined()
        expect(tailRow?.topRouteKey).toBe(RL_TAIL_OFFENDER_SENTINEL)
        expect(tailRow?.tenantId).toBe(RL_UNSCOPED_SENTINEL)
        expect(tailRow?.estError).toBe(0)

        // Completeness recorded bucket overflow hits
        expect(payload.completeness?.rlOverflowHits).toBeGreaterThan(0)

        // Zero raw IP addresses or emails anywhere in serialized payload
        const serializedJson = JSON.stringify({
          rlBuckets: rlBuckets.map((b) => ({ ...b, clientHll: Buffer.from(b.clientHll).toString('hex') })),
          rlOffenders,
        })
        expect(serializedJson).not.toContain(heavyHitterIp)
        expect(serializedJson).not.toContain('10.0.0.')
        expect(serializedJson).not.toContain(emailSuffix)
      } finally {
        unregMetric()
        unregRl()
      }
    })
  })

  describe('Unresolved hash key fail-open & bootstrap background retry', () => {
    it('records buckets with zero HLL and skips offenders while key is unresolved, then activates on retry', async () => {
      const config = loadApmConfig({
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
      })
      const agg = new RateLimitOverrunAggregator(config, null)
      agg.record({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login_ip',
        route: '/auth/login',
        method: 'POST',
        clientKey: '203.0.113.5',
      })
      const sealed1 = agg.rotate()
      const res1 = agg.serializeSealedWindow(sealed1, '2026-12-24T12:00:00.000Z', 'pod-1', false)
      expect(res1.rlBuckets).toHaveLength(1)
      expect(res1.rlBuckets[0]?.limited429Count).toBe(1)
      expect(estimateHllCardinality(res1.rlBuckets[0]?.clientHll)).toBe(0)
      expect(res1.rlOffenders).toHaveLength(0)

      // Once key resolves, next window tracks HLL & offenders
      agg.setResolvedKey(buildResolvedRateLimitHashKey('k'.repeat(32), 'main_db'))
      agg.record({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login_ip',
        route: '/auth/login',
        method: 'POST',
        clientKey: '203.0.113.5',
      })
      const sealed2 = agg.rotate()
      const res2 = agg.serializeSealedWindow(sealed2, '2026-12-24T12:01:00.000Z', 'pod-1', false)
      expect(estimateHllCardinality(res2.rlBuckets[0]?.clientHll)).toBeGreaterThanOrEqual(1)
      expect(res2.rlOffenders).toHaveLength(1)
    })

    it('retries hash key resolution in bootstrap after isolationVerified and aborts cleanly on stop()', async () => {
      let attempts = 0
      const resolvedKey = buildResolvedRateLimitHashKey('r'.repeat(32), 'main_db')
      const handle = await startApmRuntime({
        role: 'server',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
          OM_APM_ENABLED: 'true',
          OM_APM_DATABASE_URL: 'postgres://localhost:5433/apm',
          OM_APM_AUTO_MIGRATE: 'false',
        },
        storage: createMockStorage(),
        retryBackoffScheduleMs: [15],
        random: () => 0.5,
        resolveRlHashKey: async () => {
          attempts += 1
          return attempts >= 2 ? resolvedKey : null
        },
      })
      expect(handle).not.toBeNull()
      await new Promise((r) => setTimeout(r, 80))
      expect(attempts).toBeGreaterThanOrEqual(2)
      expect(handle!.collector.hasRateLimitHashKey()).toBe(true)
      await handle!.stop()
    })
  })

  describe('ApmFlusher priority load shedding & ring sizing', () => {
    it('sheds rlOffenders on Pressure Level 1 (slow flush) and collapses rlBuckets on Pressure Level 2', async () => {
      const config = loadApmConfig({
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
        OM_APM_RL_HASH_KEY: 's'.repeat(32),
      })
      const hashKey = buildResolvedRateLimitHashKey('s'.repeat(32), 'env')
      let nowMs = Date.parse('2026-12-24T12:00:00.000Z')

      const collector = new ApmCollector({
        config,
        role: 'server',
        now: () => nowMs,
        initialRlHashKey: hashKey,
      })

      const written: ApmWindowPayload[] = []
      let simulateSlowFlush = true
      const storage = createMockStorage({
        onWrite: (payload) => {
          written.push(payload)
          if (simulateSlowFlush) {
            nowMs += 1_800 // Simulate 1,800 ms write latency -> triggers Pressure Level 1 on next flush
          }
        },
      })

      const flusher = new ApmFlusher({
        collector,
        storage,
        autoMigrate: false,
        now: () => nowMs,
      })

      // Window 1: normal flush (slow write sets lastFlushDurationMs = 1800)
      collector.recordRateLimit({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login_ip',
        route: '/auth/login',
        method: 'POST',
        clientKey: '203.0.113.10',
      })
      const w1Boundary = collector.getActiveBoundaryMs()
      nowMs = w1Boundary + 60_000
      await flusher.rotateAndFlush(w1Boundary)
      expect(written[0]?.rlBuckets?.length).toBe(1)
      expect(written[0]?.rlOffenders?.length).toBe(1)
      expect(flusher.getLastFlushDurationMs()).toBeGreaterThanOrEqual(1_500)

      // Window 2: Pressure Level 1 -> sheds rlOffenders while preserving rlBuckets and recording rlShedRows
      simulateSlowFlush = false
      collector.recordRateLimit({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login_ip',
        route: '/auth/login',
        method: 'POST',
        clientKey: '203.0.113.11',
      })
      const w2Boundary = collector.getActiveBoundaryMs()
      nowMs = w2Boundary + 60_000
      await flusher.rotateAndFlush(w2Boundary)
      expect(written[1]?.rlBuckets?.length).toBe(1)
      expect(written[1]?.rlOffenders?.length).toBe(0)

      // Window 3 carries Window 2's rlShedRows in completeness
      const w3Boundary = collector.getActiveBoundaryMs()
      nowMs = w3Boundary + 60_000
      await flusher.rotateAndFlush(w3Boundary)
      expect(written[2]?.completeness?.rlShedRows).toBe(1)

      // Pressure Level 2: tiny maxRingBytes collapses buckets across 2 sources into <= 2 '__shed__' rows
      const level2Written: ApmWindowPayload[] = []
      const flusher2 = new ApmFlusher({
        collector,
        storage: createMockStorage({ onWrite: (p) => { level2Written.push(p) } }),
        autoMigrate: false,
        maxRingBytes: 1_200,
        now: () => nowMs,
      })
      for (let i = 0; i < 6; i += 1) {
        collector.recordRateLimit({
          outcome: 'limited_429',
          source: i % 2 === 0 ? 'store' : 'admission',
          policyKey: `p_${i}`,
          route: `/api/r/${i}`,
          method: 'GET',
          clientKey: `203.0.113.${20 + i}`,
        })
      }
      const w4Boundary = collector.getActiveBoundaryMs()
      nowMs = w4Boundary + 60_000
      await flusher2.rotateAndFlush(w4Boundary)
      const collapsed = level2Written[0]?.rlBuckets ?? []
      expect(collapsed.length).toBe(2)
      expect(collapsed.every((b) => b.routeKey === RL_SHED_BUCKET_SENTINEL)).toBe(true)
      expect(collapsed.reduce((acc, b) => acc + b.limited429Count, 0)).toBe(6)
      expect(level2Written[0]?.rlOffenders?.length).toBe(0)
      expect(estimatePayloadBytes(level2Written[0]!)).toBeGreaterThan(0)
      expect(countPayloadEvents(level2Written[0]!)).toBeGreaterThanOrEqual(6)
    })

    it('preserves compressed IPv6 with trailing :suffix, canonicalizes IPv6 leading zeros, and conserves __tail__ when remainingBudget <= 1', () => {
      // Compressed IPv6 with trailing :suffix must NOT strip leading 2001: hextet as provider prefix
      const v6WithSuffix = normalizeClientKey('2001:db8::1:store-1')
      expect(v6WithSuffix).toEqual({
        canonicalKey: 'ip:2001:db8::1',
        clientKind: 'ip',
        normalizedIp: '2001:db8::1',
        ipVersion: 6,
      })
      const v6LeadingZeros = normalizeClientKey('2001:0db8:0000:0000::0001')
      expect(v6LeadingZeros.canonicalKey).toBe('ip:2001:db8::1')
      expect(formatClientHint('ip', v6LeadingZeros.normalizedIp, v6LeadingZeros.ipVersion, 'masked')).toBe('2001:db8:0::/48')

      // Budget edge: maxRows = 32 with 31 buckets -> remainingBudget === 1 -> single conserved __tail__ row
      const key = buildResolvedRateLimitHashKey('budget-edge-key-0123456789abcdef', 'env')
      const tightConfig = loadApmConfig({
        OM_APM_RL_MAX_BUCKETS: '32',
        OM_APM_RL_MAX_ROWS_PER_FLUSH: '32',
        OM_APM_RL_TOP_OFFENDERS: '25',
      })
      const agg1 = new RateLimitOverrunAggregator(tightConfig, key)
      for (let i = 0; i < 31; i += 1) {
        agg1.record({
          outcome: 'limited_429',
          source: 'store',
          policyKey: `p_${i}`,
          route: `/api/r/${i}`,
          method: 'GET',
          clientKey: `203.0.113.${i + 1}`,
        })
      }
      const res1 = agg1.serializeSealedWindow(agg1.rotate(), new Date().toISOString(), 'inst-tight', false)
      expect(res1.rlBuckets.length).toBe(31)
      expect(res1.rlOffenders.length).toBe(1)
      expect(res1.rlOffenders[0]?.clientHash).toBe(RL_TAIL_OFFENDER_SENTINEL)
      expect(res1.rlOffenders[0]?.limited429Count).toBe(31)

      // Budget edge: 35 distinct buckets >= maxRows (32) -> remainingBudget === 0 -> accounts rlShedRows
      const agg0 = new RateLimitOverrunAggregator(tightConfig, key)
      for (let i = 0; i < 35; i += 1) {
        agg0.record({
          outcome: 'limited_429',
          source: 'store',
          policyKey: `p_${i}`,
          route: `/api/r/${i}`,
          method: 'GET',
          clientKey: `203.0.113.${i + 1}`,
        })
      }
      const res0 = agg0.serializeSealedWindow(agg0.rotate(), new Date().toISOString(), 'inst-tight', false)
      expect(res0.rlBuckets.length).toBe(32)
      expect(res0.rlOffenders.length).toBe(0)
      expect(res0.rlShedRows).toBeGreaterThan(0)
    })
  })
})
