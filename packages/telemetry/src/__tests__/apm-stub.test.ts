import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { hasPoolQueryObserver, observePoolQueries } from '@open-mercato/shared/lib/observability/poolQueryObserver'
import {
  finishObservedRequest,
  hasRequestObserver,
  startObservedRequest,
} from '@open-mercato/shared/lib/observability/requestObserver'
import {
  APM_STUB_HISTOGRAM_BOUNDS_MS,
  APM_STUB_OVERFLOW_KEY,
  createKeyedAggregate,
  createDistribution,
  disposeApmStub,
  fingerprintStatement,
  histogramBucketIndex,
  recordDistribution,
  registerApmStub,
  summarizeIntervals,
} from '../perf/apm-stub'

const repoRoot = path.resolve(__dirname, '../../../..')

function flat(intervals: Array<[number, number]>): number[] {
  return intervals.flat()
}

describe('histogram buckets', () => {
  it.each([
    [0, 0],
    [0.4, 0],
    [1, 0],
    [1.01, 1],
    [5, 1],
    [9.9, 2],
    [75, 5],
    [76, 6],
    [1000, 10],
    [10000, 13],
    [10000.5, 14],
  ])('places %p ms in bucket %p', (value, bucket) => {
    expect(histogramBucketIndex(value)).toBe(bucket)
  })

  it('records count, sum and one bucket per value in a Uint32Array', () => {
    const distribution = createDistribution()
    recordDistribution(distribution, 3)
    recordDistribution(distribution, 3)
    recordDistribution(distribution, 20_000)
    expect(distribution.buckets).toBeInstanceOf(Uint32Array)
    expect(distribution.buckets).toHaveLength(APM_STUB_HISTOGRAM_BOUNDS_MS.length + 1)
    expect(distribution.count).toBe(3)
    expect(distribution.sum).toBe(20_006)
    expect(Array.from(distribution.buckets)).toEqual([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  })
})

describe('summarizeIntervals', () => {
  it('returns zeros for no intervals', () => {
    expect(summarizeIntervals([], 0, 10)).toEqual({ count: 0, sumMs: 0, unionMs: 0 })
  })

  it('adds disjoint intervals', () => {
    expect(summarizeIntervals(flat([[6, 9], [1, 2]]), 0, 10)).toEqual({ count: 2, sumMs: 4, unionMs: 4 })
  })

  it('merges overlapping intervals', () => {
    expect(summarizeIntervals(flat([[0, 3], [2, 5]]), 0, 10)).toEqual({ count: 2, sumMs: 6, unionMs: 5 })
  })

  it('merges nested intervals', () => {
    expect(summarizeIntervals(flat([[2, 3], [0, 10], [4, 6]]), 0, 10)).toEqual({ count: 3, sumMs: 13, unionMs: 10 })
  })

  it('merges touching intervals', () => {
    expect(summarizeIntervals(flat([[0, 2], [2, 4]]), 0, 10)).toEqual({ count: 2, sumMs: 4, unionMs: 4 })
  })

  it('clamps intervals to the request window', () => {
    expect(summarizeIntervals(flat([[-5, 2], [8, 15]]), 0, 10)).toEqual({ count: 2, sumMs: 4, unionMs: 4 })
  })

  it('clamps an interval still in flight at the request end', () => {
    expect(summarizeIntervals([7, Number.NaN], 0, 10)).toEqual({ count: 1, sumMs: 3, unionMs: 3 })
  })

  it('drops intervals that start at or after the response', () => {
    expect(summarizeIntervals(flat([[1, 3], [10, 12], [11, 20]]), 0, 10)).toEqual({ count: 1, sumMs: 2, unionMs: 2 })
    expect(summarizeIntervals([12, Number.NaN], 0, 10)).toEqual({ count: 0, sumMs: 0, unionMs: 0 })
  })
})

describe('createKeyedAggregate', () => {
  it('caps distinct keys and routes the rest to __other__ with an overflow counter', () => {
    const aggregate = createKeyedAggregate(2, createDistribution)
    const first = aggregate.resolve('a')
    aggregate.resolve('b')
    const overflowC = aggregate.resolve('c')
    const overflowD = aggregate.resolve('d')
    expect(aggregate.resolve('a')).toBe(first)
    expect(overflowC).toBe(overflowD)
    expect(aggregate.entries.get(APM_STUB_OVERFLOW_KEY)).toBe(overflowC)
    expect(aggregate.keyCount).toBe(2)
    expect(aggregate.overflowCount).toBe(2)
    expect(aggregate.entries.size).toBe(3)
  })
})

describe('fingerprintStatement', () => {
  it('collapses literals and fails closed', () => {
    expect(fingerprintStatement("select * from t where id = 'abc' and n in (1, 2, 3)"))
      .toBe(fingerprintStatement("select * from t where id = 'xyz' and n in (4)"))
    expect(fingerprintStatement("select 'unterminated")).toBe('[redacted]')
    expect(fingerprintStatement(null)).toBe('[redacted]')
  })
})

describe('registerApmStub end to end', () => {
  afterEach(() => disposeApmStub())

  function createClient() {
    const pool = new EventEmitter()
    expect(observePoolQueries(pool)).toBe(true)
    const pending: Array<() => void> = []
    const client = {
      query: (text: string) => {
        if (text.startsWith('deferred')) {
          return new Promise((resolve) => pending.push(() => resolve({ rows: [] })))
        }
        return Promise.resolve({ rows: [] })
      },
    }
    pool.emit('connect', client)
    return { client, pending }
  }

  it('is absent until registered and fully removed after dispose', () => {
    expect(hasPoolQueryObserver()).toBe(false)
    expect(hasRequestObserver()).toBe(false)
    expect(startObservedRequest()).toBeNull()
    registerApmStub('test', { logIntervalMs: 3_600_000 })
    expect(hasPoolQueryObserver()).toBe(true)
    expect(hasRequestObserver()).toBe(true)
    disposeApmStub()
    expect(hasPoolQueryObserver()).toBe(false)
    expect(hasRequestObserver()).toBe(false)
    expect(observePoolQueries(new EventEmitter())).toBe(false)
  })

  it('aggregates fingerprints and per-route DB time, ignoring work after the response', async () => {
    const stub = registerApmStub('test', { logIntervalMs: 3_600_000 })
    expect(registerApmStub('test')).toBe(stub)
    const { client, pending } = createClient()

    await client.query('select 1 from outside_request')

    let lateQuery: Promise<unknown> | undefined
    await runInOwnedRequestScope(async () => {
      const handle = startObservedRequest()
      expect(handle).not.toBeNull()
      expect(startObservedRequest()).toBeNull()
      await client.query("select * from items where id = 'a'")
      await client.query("select * from items where id = 'b'")
      const inFlight = client.query('deferred select pg_sleep(1)')
      finishObservedRequest(handle, 'GET', '/api/items', 200)
      lateQuery = client.query('select 1 from after_response')
      pending.forEach((resolve) => resolve())
      await inFlight
      await lateQuery
    })

    const snapshot = stub.snapshot()
    expect(snapshot.queriesObserved).toBe(5)
    expect(snapshot.queriesInRequests).toBe(2)
    expect(snapshot.requestsFinalized).toBe(1)
    expect(snapshot.fingerprints).toBe(4)
    expect(snapshot.fingerprintOverflow).toBe(0)
    expect(snapshot.observerErrors).toBe(0)
    expect(snapshot.approxBytes).toBeGreaterThan(0)

    const itemsFingerprint = stub.fingerprints.entries.get(fingerprintStatement("select * from items where id = 'a'"))
    expect(itemsFingerprint?.count).toBe(2)

    const route = stub.routes.entries.get('GET /api/items')
    expect(route?.queries.sum).toBe(3)
    expect(route?.wallMs.count).toBe(1)
    expect(route?.dbUnionMs.sum).toBeLessThanOrEqual(route?.wallMs.sum ?? 0)
    expect(route?.dbUnionMs.sum).toBeLessThanOrEqual(route?.dbSumMs.sum ?? 0)
  })

  it('records the 5xx exit path once', async () => {
    const stub = registerApmStub('test', { logIntervalMs: 3_600_000 })
    await runInOwnedRequestScope(async () => {
      const handle = startObservedRequest()
      finishObservedRequest(handle, 'POST', '/api/broken', 500)
      finishObservedRequest(handle, 'POST', '/api/broken', 500)
    })
    const route = stub.routes.entries.get('POST /api/broken')
    expect(route?.wallMs.count).toBe(1)
    expect(route?.serverErrors).toBe(1)
    expect(route?.queries.sum).toBe(0)
  })
})

describe('host wiring', () => {
  it.each([
    'apps/mercato/src/instrumentation.ts',
    'packages/create-app/template/src/instrumentation.ts',
    'packages/cli/src/bin.ts',
  ])('%s loads the stub only through a flag-gated dynamic import', (relativePath) => {
    const source = fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')
    expect(source).not.toMatch(/from\s+['"]@open-mercato\/telemetry\/perf\/apm-stub['"]/)
    expect(source).not.toMatch(/from\s+['"]@open-mercato\/shared\/lib\/observability\/apmStubFlag['"]/)
    expect(source).toMatch(/if \(isApmStubEnabled\(\)\) \{\s+try \{\s+const \{ registerApmStub \} = await import\('@open-mercato\/telemetry\/perf\/apm-stub'\)/)
    expect(source).toContain('PERF_APM_STUB is on but the APM stub failed to load')
  })
})
