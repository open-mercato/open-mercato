/**
 * Fail-open flush path for the Phase 0 APM PoC (poc/apm-phase0 branch only).
 *
 * Report §8.5: 3 consecutive failures or timeouts (3000 ms) open the breaker
 * for 30 s, doubling per consecutive re-open up to 300 s; while open, closed
 * windows are dropped immediately (counted) and the pending queue is released
 * so a dead APM database never grows memory. Pending batches are also capped
 * by bytes; the oldest batch is dropped first.
 */
import type { ApmBatch } from './apm-collector'

export type ApmSink = {
  write(batch: ApmBatch): Promise<void>
  close(): Promise<void>
}

export type CircuitBreakerState = 'closed' | 'open' | 'half-open'

export type CircuitBreaker = {
  state(nowMs: number): CircuitBreakerState
  canAttempt(nowMs: number): boolean
  recordSuccess(nowMs: number): void
  recordFailure(nowMs: number): boolean
  openMsTotal(nowMs: number): number
  opens(): number
}

export function createCircuitBreaker(options: { failureThreshold: number; openMs: number; maxOpenMs: number }): CircuitBreaker {
  let consecutiveFailures = 0
  let openUntil = 0
  let openedAt: number | null = null
  let currentOpenMs = options.openMs
  let openTotal = 0
  let openCount = 0
  let halfOpenInFlight = false

  const state = (nowMs: number): CircuitBreakerState => {
    if (openedAt === null) return 'closed'
    return nowMs < openUntil ? 'open' : 'half-open'
  }

  const open = (nowMs: number) => {
    if (openedAt !== null) {
      openTotal += nowMs - openedAt
      currentOpenMs = Math.min(currentOpenMs * 2, options.maxOpenMs)
    } else {
      currentOpenMs = options.openMs
    }
    openedAt = nowMs
    openUntil = nowMs + currentOpenMs
    openCount += 1
  }

  return {
    state,
    canAttempt(nowMs) {
      const current = state(nowMs)
      if (current === 'closed') return true
      if (current === 'open' || halfOpenInFlight) return false
      halfOpenInFlight = true
      return true
    },
    recordSuccess(nowMs) {
      if (openedAt !== null) openTotal += nowMs - openedAt
      openedAt = null
      halfOpenInFlight = false
      consecutiveFailures = 0
      currentOpenMs = options.openMs
    },
    recordFailure(nowMs) {
      halfOpenInFlight = false
      if (openedAt !== null) {
        open(nowMs)
        return true
      }
      consecutiveFailures += 1
      if (consecutiveFailures < options.failureThreshold) return false
      consecutiveFailures = 0
      open(nowMs)
      return true
    },
    openMsTotal(nowMs) {
      return openTotal + (openedAt === null ? 0 : Math.max(0, Math.min(nowMs, openUntil) - openedAt))
    },
    opens: () => openCount,
  }
}

export class ApmTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`[internal] APM sink write exceeded ${timeoutMs} ms`)
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ApmTimeoutError(timeoutMs)), timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export type ApmFlusherCounters = {
  droppedRows: number
  droppedSamples: number
  droppedBatches: number
  flushFailures: number
  flushedRows: number
  flushedSamples: number
  flushes: number
  pendingBatches: number
  pendingBytes: number
  breakerState: CircuitBreakerState
  breakerOpens: number
  breakerOpenMs: number
  lastError: string | null
}

export type ApmFlusher = {
  enqueue(batch: ApmBatch): void
  flush(): Promise<void>
  counters(): ApmFlusherCounters
}

export type ApmFlusherOptions = {
  sink: ApmSink | null
  breaker: CircuitBreaker
  maxPendingBytes: number
  ioTimeoutMs: number
  now?: () => number
  onStateChange?: (event: { state: CircuitBreakerState; error: string | null }) => void
}

export function createApmFlusher(options: ApmFlusherOptions): ApmFlusher {
  const now = options.now ?? (() => Date.now())
  const pending: ApmBatch[] = []
  let pendingBytes = 0
  let inFlight: Promise<void> | null = null
  let lastError: string | null = null
  const totals = { droppedRows: 0, droppedSamples: 0, droppedBatches: 0, flushFailures: 0, flushedRows: 0, flushedSamples: 0, flushes: 0 }

  const drop = (batch: ApmBatch) => {
    totals.droppedRows += batch.buckets.length
    totals.droppedSamples += batch.samples.length
    totals.droppedBatches += 1
  }

  const releasePending = () => {
    for (const batch of pending) drop(batch)
    pending.length = 0
    pendingBytes = 0
  }

  const enqueue = (batch: ApmBatch) => {
    if (!options.sink || options.breaker.state(now()) === 'open') {
      drop(batch)
      return
    }
    pending.push(batch)
    pendingBytes += batch.bytes
    while (pendingBytes > options.maxPendingBytes && pending.length > 0) {
      const oldest = pending.shift()
      if (!oldest) break
      pendingBytes -= oldest.bytes
      drop(oldest)
    }
  }

  const drain = async () => {
    const sink = options.sink
    if (!sink) return
    while (pending.length > 0) {
      const startedAt = now()
      if (!options.breaker.canAttempt(startedAt)) {
        if (options.breaker.state(startedAt) === 'open') releasePending()
        return
      }
      const wasHalfOpen = options.breaker.state(startedAt) === 'half-open'
      const batch = pending[0]
      try {
        await withTimeout(sink.write(batch), options.ioTimeoutMs)
        pending.shift()
        pendingBytes -= batch.bytes
        totals.flushedRows += batch.buckets.length
        totals.flushedSamples += batch.samples.length
        totals.flushes += 1
        options.breaker.recordSuccess(now())
        if (wasHalfOpen) {
          lastError = null
          options.onStateChange?.({ state: 'closed', error: null })
        }
      } catch (error) {
        totals.flushFailures += 1
        lastError = error instanceof Error ? error.message : String(error)
        const opened = options.breaker.recordFailure(now())
        if (opened) {
          releasePending()
          options.onStateChange?.({ state: 'open', error: lastError })
        }
        return
      }
    }
  }

  const flush = (): Promise<void> => {
    if (inFlight) return inFlight
    inFlight = drain().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  const counters = (): ApmFlusherCounters => {
    const nowMs = now()
    return {
      ...totals,
      pendingBatches: pending.length,
      pendingBytes,
      breakerState: options.breaker.state(nowMs),
      breakerOpens: options.breaker.opens(),
      breakerOpenMs: options.breaker.openMsTotal(nowMs),
      lastError,
    }
  }

  return { enqueue, flush, counters }
}
