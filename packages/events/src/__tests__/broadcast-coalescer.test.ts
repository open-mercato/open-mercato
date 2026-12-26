import {
  BROADCAST_FLUSH_DEADLINE_MS,
  flushPendingBroadcasts,
  resetBroadcastCoalescerForTests,
  resolveBroadcastCoalesceIntervalMs,
  submitBroadcast,
} from '../broadcast-coalescer'

const INTERVAL_MS = 50

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('broadcast coalescer', () => {
  const originalInterval = process.env.OM_BROADCAST_COALESCE_INTERVAL_MS

  afterEach(() => {
    resetBroadcastCoalescerForTests()
    if (originalInterval === undefined) delete process.env.OM_BROADCAST_COALESCE_INTERVAL_MS
    else process.env.OM_BROADCAST_COALESCE_INTERVAL_MS = originalInterval
  })

  it('collapses a burst to a leading dispatch plus a trailing flush carrying the newest payload', async () => {
    const delivered: number[] = []

    for (let index = 0; index < 50; index += 1) {
      await submitBroadcast('key', async () => { delivered.push(index) }, { intervalMs: INTERVAL_MS })
    }

    // Leading edge only, so far: the other 49 were superseded, not delivered.
    expect(delivered).toEqual([0])

    await wait(INTERVAL_MS * 2)

    // The trailing flush is unconditional, and the survivor is the LAST emit —
    // the property that keeps a DataTable from ending a burst stale.
    expect(delivered).toEqual([0, 49])
  })

  it('never lets one key suppress or impersonate another', async () => {
    const tenantA: string[] = []
    const tenantB: string[] = []

    await submitBroadcast('event::tenant-a::', async () => { tenantA.push('a1') }, { intervalMs: INTERVAL_MS })
    await submitBroadcast('event::tenant-b::', async () => { tenantB.push('b1') }, { intervalMs: INTERVAL_MS })
    await submitBroadcast('event::tenant-a::', async () => { tenantA.push('a2') }, { intervalMs: INTERVAL_MS })
    await submitBroadcast('event::tenant-b::', async () => { tenantB.push('b2') }, { intervalMs: INTERVAL_MS })

    expect(tenantA).toEqual(['a1'])
    expect(tenantB).toEqual(['b1'])

    await wait(INTERVAL_MS * 2)

    expect(tenantA).toEqual(['a1', 'a2'])
    expect(tenantB).toEqual(['b1', 'b2'])
  })

  it('dispatches every submission synchronously when the interval is zero', async () => {
    const delivered: number[] = []

    for (let index = 0; index < 5; index += 1) {
      await submitBroadcast('key', async () => { delivered.push(index) }, { intervalMs: 0 })
    }

    expect(delivered).toEqual([0, 1, 2, 3, 4])
  })

  it('contains a failing deferred dispatch so the next window still delivers', async () => {
    const delivered: string[] = []

    await submitBroadcast('key', async () => { delivered.push('leading') }, { intervalMs: INTERVAL_MS })
    await submitBroadcast('key', async () => { throw new Error('[internal] pg_notify unavailable') }, { intervalMs: INTERVAL_MS })

    await wait(INTERVAL_MS * 2)

    await submitBroadcast('key', async () => { delivered.push('after-failure') }, { intervalMs: INTERVAL_MS })
    await wait(INTERVAL_MS * 2)

    expect(delivered).toContain('leading')
    expect(delivered).toContain('after-failure')
  })

  it('flushes pending survivors on shutdown instead of dropping the tail', async () => {
    const delivered: string[] = []

    await submitBroadcast('key', async () => { delivered.push('leading') }, { intervalMs: 10_000 })
    await submitBroadcast('key', async () => { delivered.push('tail') }, { intervalMs: 10_000 })

    expect(delivered).toEqual(['leading'])

    await flushPendingBroadcasts()

    expect(delivered).toEqual(['leading', 'tail'])
  })

  it('bounds a shutdown flush by its deadline when a dispatch hangs', async () => {
    const delivered: string[] = []

    await submitBroadcast('key', async () => { delivered.push('leading') }, { intervalMs: 10_000 })
    await submitBroadcast('key', () => new Promise<void>(() => {}), { intervalMs: 10_000 })
    await submitBroadcast('other', async () => { delivered.push('other-leading') }, { intervalMs: 10_000 })
    await submitBroadcast('other', async () => { delivered.push('other-tail') }, { intervalMs: 10_000 })

    const startedAt = Date.now()
    await flushPendingBroadcasts({ deadlineMs: INTERVAL_MS })
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeGreaterThanOrEqual(INTERVAL_MS - 5)
    expect(elapsedMs).toBeLessThan(INTERVAL_MS * 20)
    expect(delivered).toEqual(['leading', 'other-leading', 'other-tail'])
  })

  it('exposes a fixed 3000ms exit deadline', () => {
    expect(BROADCAST_FLUSH_DEADLINE_MS).toBe(3000)
  })

  it('never runs two deliveries of one key concurrently, so an older payload cannot land last', async () => {
    const started: string[] = []
    const finished: string[] = []

    const slowDispatch = (label: string, durationMs: number) => async () => {
      started.push(label)
      await wait(durationMs)
      finished.push(label)
    }

    // Launch the second submission WHILE the slow leading edge is still in flight
    // (exceeding one interval window) to prove the trailing timer does not arm
    // until after the leading dispatch settles.
    const leadingPromise = submitBroadcast('key', slowDispatch('first', INTERVAL_MS * 3), { intervalMs: INTERVAL_MS })
    await wait(Math.floor(INTERVAL_MS / 2))
    await submitBroadcast('key', slowDispatch('second', 0), { intervalMs: INTERVAL_MS })
    await leadingPromise

    // Still must not have started 'second' while 'first' was running.
    expect(started).toEqual(['first'])
    expect(finished).toEqual(['first'])

    await wait(INTERVAL_MS * 3)

    expect(started).toEqual(['first', 'second'])
    expect(finished).toEqual(['first', 'second'])
    expect(finished.indexOf('first')).toBeLessThan(started.indexOf('second'))
  })

  it('cleans up entry when leading dispatch rejects with nothing queued, allowing immediate retry', async () => {
    const delivered: string[] = []
    await expect(
      submitBroadcast('fail-key', async () => { throw new Error('leading failed') }, { intervalMs: 10_000 }),
    ).rejects.toThrow('leading failed')

    // Next submission must run immediately as a fresh leading edge, not sit waiting 10s.
    await submitBroadcast('fail-key', async () => { delivered.push('retried-now') }, { intervalMs: 10_000 })
    expect(delivered).toEqual(['retried-now'])
  })

  it('reports telemetry error when a deferred coalesced dispatch fails', async () => {
    const { registerTelemetryErrorReporter } = await import('@open-mercato/shared/lib/telemetry/runtime')
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    try {
      await submitBroadcast('telemetry-key', async () => undefined, { intervalMs: INTERVAL_MS })
      const err = new Error('deferred failure')
      await submitBroadcast('telemetry-key', async () => { throw err }, { intervalMs: INTERVAL_MS })
      await wait(INTERVAL_MS * 2)
      expect(report).toHaveBeenCalledWith(err, {
        module: 'events',
        code: 'events.broadcast_coalesced_dispatch_failed',
      })
    } finally {
      unregister()
    }
  })

  it('forgets a key once its burst ends, so pending state stays bounded', async () => {
    const delivered: string[] = []
    await submitBroadcast('key', async () => { delivered.push('first') }, { intervalMs: INTERVAL_MS })
    await wait(INTERVAL_MS * 2)

    // The window closed with nothing superseded, so the next submit is a fresh
    // leading edge rather than a queued survivor.
    await submitBroadcast('key', async () => { delivered.push('second') }, { intervalMs: INTERVAL_MS })

    expect(delivered).toEqual(['first', 'second'])
  })

  describe('interval resolution', () => {
    it('defaults to 250ms and rejects unusable values', () => {
      delete process.env.OM_BROADCAST_COALESCE_INTERVAL_MS
      expect(resolveBroadcastCoalesceIntervalMs()).toBe(250)

      process.env.OM_BROADCAST_COALESCE_INTERVAL_MS = '0'
      expect(resolveBroadcastCoalesceIntervalMs()).toBe(0)

      process.env.OM_BROADCAST_COALESCE_INTERVAL_MS = '1000'
      expect(resolveBroadcastCoalesceIntervalMs()).toBe(1000)

      process.env.OM_BROADCAST_COALESCE_INTERVAL_MS = '-5'
      expect(resolveBroadcastCoalesceIntervalMs()).toBe(250)

      process.env.OM_BROADCAST_COALESCE_INTERVAL_MS = 'soon'
      expect(resolveBroadcastCoalesceIntervalMs()).toBe(250)
    })
  })
})
