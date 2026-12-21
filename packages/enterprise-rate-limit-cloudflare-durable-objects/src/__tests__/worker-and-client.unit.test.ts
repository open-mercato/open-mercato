import { runRateLimitStoreConformanceSuite } from '@open-mercato/shared/lib/ratelimit/conformance'
import {
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  createCloudflareDurableObjectsStore,
  redactCloudflareDurableObjectsSettings,
  settings,
  signCloudflareRateLimitRequest,
} from '../provider'
import { cloudflareDurableObjectsRateLimitProviderRegistration } from '../registration'
import {
  MercatoRateLimitBucketDO,
  handleRateLimitWorkerRequest,
  type RateLimitWorkerEnv,
  type WorkerDurableObjectNamespace,
  type WorkerDurableObjectState,
} from '../../worker/index'

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef'
const PREV_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210'

type FakeRow = {
  consumed_points: number
  window_expires_at_ms: number | null
  blocked_until_ms: number | null
}

function createFakeDoHarness(nowFn: () => number = Date.now) {
  const instances = new Map<
    string,
    {
      doInstance: MercatoRateLimitBucketDO
      getAlarm: () => number | null
      hasTable: () => boolean
    }
  >()
  let idFromNameCalls = 0

  const namespace: WorkerDurableObjectNamespace = {
    idFromName(name: string) {
      idFromNameCalls += 1
      return name
    },
    get(id: unknown) {
      const key = String(id)
      let entry = instances.get(key)
      if (!entry) {
        let tableExists = false
        let row: FakeRow | null = null
        let alarmTime: number | null = null

        const state: WorkerDurableObjectState = {
          storage: {
            sql: {
              exec<T>(query: string, ...bindings: unknown[]) {
                const normalized = query.trim().toUpperCase()
                if (normalized.startsWith('CREATE TABLE IF NOT EXISTS BUCKET_STATE')) {
                  tableExists = true
                  return { toArray: () => [] as T[] }
                }
                if (!tableExists) {
                  throw new Error('SQLITE_ERROR: no such table: bucket_state')
                }
                if (normalized.startsWith('SELECT')) {
                  return { toArray: () => (row ? [{ ...row }] : []) as T[] }
                }
                if (normalized.startsWith('INSERT INTO BUCKET_STATE')) {
                  row = {
                    consumed_points: Number(bindings[0]),
                    window_expires_at_ms: bindings[1] === null ? null : Number(bindings[1]),
                    blocked_until_ms: bindings[2] === null ? null : Number(bindings[2]),
                  }
                  return { toArray: () => [] as T[] }
                }
                throw new Error(`Unsupported SQL in test harness: ${query}`)
              },
            },
            transactionSync<T>(closure: () => T): T {
              return closure()
            },
            async getAlarm() {
              return alarmTime
            },
            async setAlarm(scheduledTime: number | Date) {
              alarmTime = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime
            },
            async deleteAlarm() {
              alarmTime = null
            },
            async deleteAll() {
              // Mirrors Cloudflare SQLite DO deleteAll(): drops all SQLite tables while warm DO stays resident!
              tableExists = false
              row = null
            },
          },
          async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
            return callback()
          },
        }

        const doInstance = new MercatoRateLimitBucketDO(
          state,
          { RATE_LIMIT_BUCKETS: namespace },
          nowFn,
        )
        entry = {
          doInstance,
          getAlarm: () => alarmTime,
          hasTable: () => tableExists,
        }
        instances.set(key, entry)
      }
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => entry!.doInstance.fetch(new Request(input, init)),
      }
    },
  }

  return {
    namespace,
    instances,
    getIdFromNameCalls: () => idFromNameCalls,
  }
}

describe('@open-mercato/enterprise-rate-limit-cloudflare-durable-objects', () => {
  afterEach(() => {
    resetRateLimitProviderSelection()
  })

  it('validates strict HTTPS settings, Access headers requirement, and redaction', () => {
    expect(
      settings.safeParse({
        endpoint: 'http://insecure.workers.dev',
        signingSecret: TEST_SECRET,
      }).success,
    ).toBe(false)

    expect(
      settings.safeParse({
        endpoint: 'https://rl.example.workers.dev',
        authMode: 'access-and-hmac',
        signingSecret: TEST_SECRET,
      }).success,
    ).toBe(false)

    const valid = settings.parse({
      endpoint: 'https://rl.example.workers.dev',
      authMode: 'access-and-hmac',
      signingSecret: TEST_SECRET,
      accessClientId: 'cf-client-id',
      accessClientSecret: 'cf-client-secret',
    })
    const redacted = redactCloudflareDurableObjectsSettings(valid)
    expect(redacted).toMatchObject({
      endpointHost: 'rl.example.workers.dev',
      signingSecret: '[redacted]',
      accessClientId: '[redacted]',
      accessClientSecret: '[redacted]',
    })
  })

  it('passes the FULL OSS v1 conformance suite end-to-end through signed Worker + MercatoRateLimitBucketDO', async () => {
    const harness = createFakeDoHarness()
    const env: RateLimitWorkerEnv = {
      RATE_LIMIT_BUCKETS: harness.namespace,
      OM_RATE_LIMIT_CF_SIGNING_SECRET: TEST_SECRET,
      OM_RATE_LIMIT_NAMESPACE: 'prod-cf',
    }
    const config = settings.parse({
      endpoint: 'https://rl.example.workers.dev',
      signingSecret: TEST_SECRET,
    })

    const store = createCloudflareDurableObjectsStore(config, 'prod-cf', {
      fetchFn: (input, init) => handleRateLimitWorkerRequest(new Request(input, init), env),
    })

    const summary = await runRateLimitStoreConformanceSuite(store, {
      shortWindowSec: 1,
      expiryGraceMs: 120,
    })
    expect(summary.failed).toBe(0)
    expect(summary.passed).toBe(summary.cases.length)
  })

  it('enforces pre-routing 4 KiB cap, ±30s skew, protocol/namespace checks, fail-closed 503, and dual-secret rotation', async () => {
    const harness = createFakeDoHarness()
    const baseEnv: RateLimitWorkerEnv = {
      RATE_LIMIT_BUCKETS: harness.namespace,
      OM_RATE_LIMIT_CF_SIGNING_SECRET: TEST_SECRET,
      OM_RATE_LIMIT_CF_SIGNING_SECRET_PREVIOUS: PREV_SECRET,
      OM_RATE_LIMIT_NAMESPACE: 'prod-cf',
    }

    // 1. Fail-closed 503 when Worker secret missing
    const unconfigured = await handleRateLimitWorkerRequest(
      new Request('https://rl.example.workers.dev/v1/health'),
      { RATE_LIMIT_BUCKETS: harness.namespace },
    )
    expect(unconfigured.status).toBe(503)

    // 2. Streaming 4 KiB cap rejects oversized body BEFORE DO routing
    const oversizedBody = 'x'.repeat(5_000)
    const oversizedResp = await handleRateLimitWorkerRequest(
      new Request('https://rl.example.workers.dev/v1/ops', {
        method: 'POST',
        body: oversizedBody,
        headers: signCloudflareRateLimitRequest({
          method: 'POST',
          pathWithQuery: '/v1/ops',
          namespace: 'prod-cf',
          body: oversizedBody,
          signingSecret: TEST_SECRET,
          timestampMs: Date.now(),
        }),
      }),
      baseEnv,
    )
    expect(oversizedResp.status).toBe(413)
    expect(harness.getIdFromNameCalls()).toBe(0)

    // 3. Stale or non-integer timestamp rejected with 401 before DO routing
    const body = JSON.stringify({ op: 'delete', bucketKey: 'abc' })
    const staleResp = await handleRateLimitWorkerRequest(
      new Request('https://rl.example.workers.dev/v1/ops', {
        method: 'POST',
        body,
        headers: signCloudflareRateLimitRequest({
          method: 'POST',
          pathWithQuery: '/v1/ops',
          namespace: 'prod-cf',
          body,
          signingSecret: TEST_SECRET,
          timestampMs: Date.now() - 45_000,
        }),
      }),
      baseEnv,
    )
    expect(staleResp.status).toBe(401)
    expect(harness.getIdFromNameCalls()).toBe(0)

    const nonIntTsResp = await handleRateLimitWorkerRequest(
      new Request('https://rl.example.workers.dev/v1/health', {
        method: 'GET',
        headers: {
          'x-om-rl-protocol': '1',
          'x-om-rl-namespace': 'prod-cf',
          'x-om-rl-timestamp': '1e12',
          'x-om-rl-signature': '0'.repeat(64),
        },
      }),
      baseEnv,
    )
    expect(nonIntTsResp.status).toBe(401)
    expect(harness.getIdFromNameCalls()).toBe(0)

    // 4. Namespace mismatch rejected with 403
    const wrongNsResp = await handleRateLimitWorkerRequest(
      new Request('https://rl.example.workers.dev/v1/health', {
        method: 'GET',
        headers: signCloudflareRateLimitRequest({
          method: 'GET',
          pathWithQuery: '/v1/health',
          namespace: 'other-ns',
          body: '',
          signingSecret: TEST_SECRET,
          timestampMs: Date.now(),
        }),
      }),
      baseEnv,
    )
    expect(wrongNsResp.status).toBe(403)

    // 5. Dual-secret rotation: previous secret accepted on signed /v1/health without touching any DO
    const rotatedResp = await handleRateLimitWorkerRequest(
      new Request('https://rl.example.workers.dev/v1/health', {
        method: 'GET',
        headers: signCloudflareRateLimitRequest({
          method: 'GET',
          pathWithQuery: '/v1/health',
          namespace: 'prod-cf',
          body: '',
          signingSecret: PREV_SECRET,
          timestampMs: Date.now(),
        }),
      }),
      baseEnv,
    )
    expect(rotatedResp.status).toBe(200)
    expect(await rotatedResp.json()).toEqual({ ok: true, protocolVersion: 1, namespaceMatch: true })
    expect(harness.getIdFromNameCalls()).toBe(0)
  })

  it('handles warm-DO post-alarm deleteAll() table recreation, early-alarm reschedule, and indefinite deleteAlarm()', async () => {
    let clock = 10_000_000
    const harness = createFakeDoHarness(() => clock)
    const env: RateLimitWorkerEnv = {
      RATE_LIMIT_BUCKETS: harness.namespace,
      OM_RATE_LIMIT_CF_SIGNING_SECRET: TEST_SECRET,
      OM_RATE_LIMIT_NAMESPACE: 'prod-cf',
    }
    const config = settings.parse({
      endpoint: 'https://rl.example.workers.dev',
      signingSecret: TEST_SECRET,
    })
    const store = createCloudflareDurableObjectsStore(config, 'prod-cf', {
      now: () => clock,
      fetchFn: (input, init) => handleRateLimitWorkerRequest(new Request(input, init), env, () => clock),
    })

    // Consume finite window -> schedules alarm
    await store.consume('warm-bucket', { points: 5, durationSec: 10, blockDurationSec: 0 }, 1)
    const entry = harness.instances.get('prod-cf:warm-bucket')!
    expect(entry.getAlarm()).toBe(clock + 11_000)

    // Fire alarm early (before expiry) -> MUST reschedule, NOT delete
    clock += 5_000
    await entry.doInstance.alarm()
    expect(entry.hasTable()).toBe(true)
    expect(await store.get('warm-bucket', { points: 5, durationSec: 10, blockDurationSec: 0 })).not.toBeNull()

    // Advance past expiry and fire alarm -> calls deleteAll() dropping SQLite table
    clock += 10_000
    await entry.doInstance.alarm()
    expect(entry.hasTable()).toBe(false)

    // Subsequent consume on the SAME warm DO lazily recreates bucket_state cleanly!
    const afterAlarm = await store.consume('warm-bucket', { points: 5, durationSec: 10, blockDurationSec: 0 }, 1)
    expect(afterAlarm.allowed).toBe(true)
    expect(afterAlarm.consumedPoints).toBe(1)
    expect(entry.hasTable()).toBe(true)

    // Indefinite block(key, 0) clears alarm and survives alarm() trigger
    await store.block('warm-bucket', 0, { points: 5, durationSec: 10, blockDurationSec: 0 })
    expect(entry.getAlarm()).toBeNull()
    clock += 1_000_000
    await entry.doInstance.alarm()
    const stillBlocked = await store.get('warm-bucket', { points: 5, durationSec: 10, blockDurationSec: 0 })
    expect(stillBlocked?.allowed).toBe(false)
    expect(stillBlocked?.msBeforeNext).toBe(-1)
  })

  it('never retries a timed-out mutation and fails closed on /registration when gate is off', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('AbortError: signal timed out'))
    const config = settings.parse({
      endpoint: 'https://rl.example.workers.dev',
      signingSecret: TEST_SECRET,
      timeoutMs: 250,
    })
    const store = createCloudflareDurableObjectsStore(
      { ...config, endpoint: `${config.endpoint}${'/'.repeat(100_000)}` },
      'prod-cf',
      { fetchFn: fetchMock },
    )

    await expect(
      store.consume('b1', { points: 5, durationSec: 60, blockDurationSec: 0 }, 1),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://rl.example.workers.dev/v1/ops')

    const settingsSpy = jest.fn()
    const closedEnv = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/cloudflare-durable-objects',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod-cf',
    }
    const reg = cloudflareDurableObjectsRateLimitProviderRegistration({ settings: settingsSpy, env: closedEnv })
    await expect(prepareRateLimitProviderSelection({ env: closedEnv, registrations: [reg] })).rejects.toMatchObject({
      code: 'enterprise_required',
    })
    expect(settingsSpy).not.toHaveBeenCalled()
  })
})
