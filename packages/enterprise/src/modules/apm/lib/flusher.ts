import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  alignMinuteBoundaryMs,
  countPayloadEvents,
  estimatePayloadBytes,
  type ApmCollector,
} from './collector'
import { createEmptyHll, mergeHllInPlace } from './hll'
import {
  computeRlBucketKey,
  RL_SHED_BUCKET_SENTINEL,
  RL_UNSCOPED_SENTINEL,
} from './rateLimitCollector'
import { sanitizeApmError } from './redact'
import type { ApmRlBucketInput, ApmStorage, ApmWindowPayload } from './storage/types'

const logger = createLogger('apm').child({ component: 'flusher' })

const ONE_MIN_MS = 60_000
const DEFAULT_FLUSH_TIMEOUT_MS = 3_000
const DEFAULT_MAX_RING_WINDOWS = 5
const DEFAULT_MAX_RING_BYTES = 4 * 1024 * 1024 // 4 MB ring buffer ceiling
const DEFAULT_FAILURE_THRESHOLD = 3
const BACKOFF_SCHEDULE_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const

export function hash32(input: string): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function safeReportApmError(
  error: unknown,
  code: string,
  attributes?: Record<string, string | number | boolean>,
): void {
  try {
    reportTelemetryError(sanitizeApmError(error, code), {
      module: 'apm',
      code,
      attributes,
    })
  } catch (reporterErr) {
    logger.warn('APM telemetry error reporter threw; degraded safely', {
      code,
      err: sanitizeApmError(reporterErr, 'reporter_threw'),
    })
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type RingEntry = {
  payload: ApmWindowPayload
  approxBytes: number
}

export type ApmFlusherOptions = {
  collector: ApmCollector
  storage: ApmStorage
  autoMigrate: boolean
  flushTimeoutMs?: number
  jitterMaxMs?: number
  maintenanceIntervalMs?: number
  failureThreshold?: number
  backoffScheduleMs?: readonly number[]
  maxRingWindows?: number
  maxRingBytes?: number
  now?: () => number
  random?: () => number
}

export class ApmFlusher {
  private readonly collector: ApmCollector
  private readonly storage: ApmStorage
  private readonly autoMigrate: boolean
  private readonly flushTimeoutMs: number
  private readonly jitterMs: number
  private readonly maintenanceIntervalMs: number
  private readonly failureThreshold: number
  private readonly backoffScheduleMs: readonly number[]
  private readonly maxRingWindows: number
  private readonly maxRingBytes: number
  private readonly now: () => number
  private readonly random: () => number

  private ring: RingEntry[] = []
  private ringBytes = 0
  private lastFlushDurationMs = 0
  private consecutiveFailures = 0
  private breakerOpen = false
  private breakerOpenedAtMs: number | null = null
  private backoffStep = 0
  private migratedAfterDeferredVerify = false

  private flushScheduleTimer: ReturnType<typeof setTimeout> | null = null
  private probeTimer: ReturnType<typeof setTimeout> | null = null
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null
  private started = false
  private stopped = false
  private flushing = false

  constructor(options: ApmFlusherOptions) {
    this.collector = options.collector
    this.storage = options.storage
    this.autoMigrate = options.autoMigrate
    this.flushTimeoutMs = options.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS
    const maxJitter = options.jitterMaxMs ?? 10_000
    this.jitterMs = maxJitter > 0 ? hash32(options.collector.instanceId) % maxJitter : 0
    this.maintenanceIntervalMs = options.maintenanceIntervalMs ?? ONE_MIN_MS
    this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
    this.backoffScheduleMs = options.backoffScheduleMs ?? BACKOFF_SCHEDULE_MS
    this.maxRingWindows = options.maxRingWindows ?? DEFAULT_MAX_RING_WINDOWS
    this.maxRingBytes = options.maxRingBytes ?? DEFAULT_MAX_RING_BYTES
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
  }

  isBreakerOpen(): boolean {
    return this.breakerOpen
  }

  getRingSize(): number {
    return this.ring.length
  }

  getRingBytes(): number {
    return this.ringBytes
  }

  getLastFlushDurationMs(): number {
    return this.lastFlushDurationMs
  }

  getCurrentBackoffMs(): number {
    if (!this.breakerOpen) return 0
    const idx = Math.min(this.backoffStep, this.backoffScheduleMs.length - 1)
    return this.backoffScheduleMs[idx] ?? 300_000
  }

  getFlushJitterMs(): number {
    return this.jitterMs
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.scheduleNextFlushTick()

    if (
      this.storage.getIsolationState() === 'unverified_pending_probe'
      || this.storage.getIsolationState() === 'migration_pending'
    ) {
      this.scheduleIndependentProbe()
    }

    this.maintenanceTimer = setInterval(() => {
      void this.runMaintenanceTick()
    }, this.maintenanceIntervalMs)
    this.maintenanceTimer.unref?.()
  }

  private scheduleNextFlushTick(): void {
    if (this.stopped) return
    if (this.flushScheduleTimer) clearTimeout(this.flushScheduleTimer)

    const nowMs = this.now()
    const nextMinuteEndMs = this.collector.getActiveBoundaryMs() + ONE_MIN_MS
    // Wait until after the next minute boundary + deterministic per-instance jitter
    const targetMs = Math.max(nextMinuteEndMs + this.jitterMs, alignMinuteBoundaryMs(nowMs) + ONE_MIN_MS + this.jitterMs)
    const delayMs = Math.max(50, targetMs - nowMs)

    this.flushScheduleTimer = setTimeout(() => {
      void this.onFlushTick(nextMinuteEndMs)
    }, delayMs)
    this.flushScheduleTimer.unref?.()
  }

  private async onFlushTick(expectedBoundaryMs: number): Promise<void> {
    if (this.stopped) return

    // PoC-5 guard: if timer woke up slightly early, wait until Date.now() >= expectedBoundaryMs
    const nowMs = this.now()
    if (nowMs < expectedBoundaryMs) {
      const remaining = Math.max(10, expectedBoundaryMs - nowMs)
      this.flushScheduleTimer = setTimeout(() => {
        void this.onFlushTick(expectedBoundaryMs)
      }, remaining)
      this.flushScheduleTimer.unref?.()
      return
    }

    try {
      await this.rotateAndFlush(expectedBoundaryMs - ONE_MIN_MS, { partial: false, force: false })
    } finally {
      this.scheduleNextFlushTick()
    }
  }

  private applyRlPriorityShedding(
    payload: ApmWindowPayload,
    approxBytes: number,
    options: { projectedRingLen: number; projectedRingBytes: number },
  ): { payload: ApmWindowPayload; approxBytes: number } {
    const rlBuckets = payload.rlBuckets ?? []
    const rlOffenders = payload.rlOffenders ?? []
    if (rlBuckets.length === 0 && rlOffenders.length === 0) {
      return { payload, approxBytes }
    }

    const level2 = options.projectedRingLen >= 4 || options.projectedRingBytes > this.maxRingBytes
    const level1 = level2 || options.projectedRingLen >= 2 || this.lastFlushDurationMs >= 1_500

    if (!level1) {
      return { payload, approxBytes }
    }

    let shedRows = 0
    let nextBuckets = rlBuckets
    let nextOffenders = rlOffenders

    if (rlOffenders.length > 0) {
      shedRows += rlOffenders.length
      nextOffenders = []
    }

    if (level2 && rlBuckets.length > 0) {
      const alreadyShedOnly = rlBuckets.every((b) => b.routeKey === RL_SHED_BUCKET_SENTINEL && b.policyKey === RL_SHED_BUCKET_SENTINEL)
      if (!alreadyShedOnly) {
        const bySource = new Map<ApmRlBucketInput['source'], ApmRlBucketInput>()
        for (const row of rlBuckets) {
          let acc = bySource.get(row.source)
          if (!acc) {
            acc = {
              bucketTs: row.bucketTs,
              instanceId: row.instanceId,
              bucketKey: computeRlBucketKey(
                RL_SHED_BUCKET_SENTINEL,
                RL_SHED_BUCKET_SENTINEL,
                row.source,
                RL_UNSCOPED_SENTINEL,
                RL_UNSCOPED_SENTINEL,
              ),
              routeKey: RL_SHED_BUCKET_SENTINEL,
              moduleId: '',
              policyKey: RL_SHED_BUCKET_SENTINEL,
              source: row.source,
              tenantId: RL_UNSCOPED_SENTINEL,
              orgId: RL_UNSCOPED_SENTINEL,
              limited429Count: 0,
              failClosed503Count: 0,
              failOpenDegradedCount: 0,
              maxRetryAfterSec: 0,
              clientHll: createEmptyHll(),
              partial: row.partial,
            }
            bySource.set(row.source, acc)
          }
          acc.limited429Count += row.limited429Count
          acc.failClosed503Count += row.failClosed503Count
          acc.failOpenDegradedCount += row.failOpenDegradedCount
          if (row.maxRetryAfterSec > acc.maxRetryAfterSec) {
            acc.maxRetryAfterSec = row.maxRetryAfterSec
          }
          mergeHllInPlace(acc.clientHll, row.clientHll)
          acc.partial = acc.partial || row.partial
        }
        const collapsed = Array.from(bySource.values())
        shedRows += Math.max(0, rlBuckets.length - collapsed.length)
        nextBuckets = collapsed
      }
    }

    if (shedRows === 0) {
      return { payload, approxBytes }
    }

    this.collector.recordNextWindowCompleteness({ rlShedRows: shedRows })
    const nextPayload: ApmWindowPayload = {
      ...payload,
      rlBuckets: nextBuckets,
      rlOffenders: nextOffenders,
    }
    return {
      payload: nextPayload,
      approxBytes: estimatePayloadBytes(nextPayload),
    }
  }

  private enqueueWindow(payload: ApmWindowPayload): void {
    const initialBytes = estimatePayloadBytes(payload)
    const shed = this.applyRlPriorityShedding(payload, initialBytes, {
      projectedRingLen: this.ring.length + 1,
      projectedRingBytes: this.ringBytes + initialBytes,
    })
    const finalPayload = shed.payload
    const approxBytes = shed.approxBytes
    // Drop oldest windows while ring exceeds count or 4 MB budget
    while (
      this.ring.length > 0
      && (this.ring.length >= this.maxRingWindows || this.ringBytes + approxBytes > this.maxRingBytes)
    ) {
      const dropped = this.ring.shift()
      if (dropped) {
        this.ringBytes = Math.max(0, this.ringBytes - dropped.approxBytes)
        this.collector.recordNextWindowCompleteness({
          droppedEvents: countPayloadEvents(dropped.payload),
        })
      }
    }
    this.ring.push({ payload: finalPayload, approxBytes })
    this.ringBytes += approxBytes
  }

  private clearRingOnPermanentDisable(): void {
    this.ring = []
    this.ringBytes = 0
  }

  private openBreaker(): void {
    const wasOpen = this.breakerOpen
    this.breakerOpen = true
    if (!wasOpen) {
      this.breakerOpenedAtMs = this.now()
      this.backoffStep = 0
    } else {
      this.backoffStep = Math.min(this.backoffStep + 1, this.backoffScheduleMs.length - 1)
    }
    this.scheduleIndependentProbe()
  }

  private closeBreaker(): void {
    if (this.breakerOpen && this.breakerOpenedAtMs !== null) {
      const openSec = Math.max(1, Math.round((this.now() - this.breakerOpenedAtMs) / 1000))
      this.collector.recordNextWindowCompleteness({ breakerOpenSeconds: openSec })
    }
    this.breakerOpen = false
    this.breakerOpenedAtMs = null
    this.consecutiveFailures = 0
    this.backoffStep = 0
    if (this.probeTimer) {
      clearTimeout(this.probeTimer)
      this.probeTimer = null
    }
  }

  private scheduleIndependentProbe(): void {
    if (this.stopped) return
    if (this.probeTimer) clearTimeout(this.probeTimer)

    const baseDelay = this.backoffScheduleMs[Math.min(this.backoffStep, this.backoffScheduleMs.length - 1)] ?? 30_000
    // Independent jittered probe timer (±15%)
    const jitterFactor = 0.85 + this.random() * 0.3
    const delayMs = Math.max(25, Math.round(baseDelay * jitterFactor))

    this.probeTimer = setTimeout(() => {
      this.probeTimer = null
      void this.runIndependentProbe()
    }, delayMs)
    this.probeTimer.unref?.()
  }

  async runIndependentProbe(): Promise<boolean> {
    if (this.stopped) return false
    const state = this.storage.getIsolationState()
    if (state === 'permanently_disabled_isolation_violation') {
      this.clearRingOnPermanentDisable()
      return false
    }

    try {
      if (state === 'unverified_pending_probe' || state === 'migration_pending') {
        if (state === 'unverified_pending_probe') {
          const verified = await withTimeout(
            this.storage.verifyIsolation({ deferOnUnavailable: true }),
            this.flushTimeoutMs,
            'APM deferred isolation check',
          )
          if (this.storage.getIsolationState() === 'permanently_disabled_isolation_violation') {
            this.clearRingOnPermanentDisable()
            return false
          }
          if (!verified) {
            this.openBreaker()
            return false
          }
        }
        if (this.autoMigrate && !this.migratedAfterDeferredVerify) {
          const migRes = await withTimeout(
            this.storage.migrate({ mode: 'try', timeoutMs: this.flushTimeoutMs * 2 }),
            this.flushTimeoutMs * 2,
            'APM deferred migration',
          )
          if (!migRes.lockAcquired) {
            this.openBreaker()
            return false
          }
          this.migratedAfterDeferredVerify = true
        }
      } else {
        const probeRes = await withTimeout(this.storage.probe(), this.flushTimeoutMs, 'APM storage probe')
        if (!probeRes.ok) {
          this.openBreaker()
          return false
        }
      }

      this.closeBreaker()
      await this.drainRingBuffer()
      return true
    } catch (error) {
      logger.warn('APM circuit-breaker probe failed', {
        backoffMs: this.getCurrentBackoffMs(),
        err: sanitizeApmError(error, 'apm_probe_failed'),
      })
      this.openBreaker()
      return false
    }
  }

  async rotateAndFlush(
    expectedBoundaryMs: number,
    options: { partial?: boolean; force?: boolean; stoppedAtIso?: string | null } = {},
  ): Promise<void> {
    const state = this.storage.getIsolationState()
    if (state === 'unconfigured' || state === 'permanently_disabled_isolation_violation') {
      this.clearRingOnPermanentDisable()
      return
    }

    const sealed = this.collector.rotate(expectedBoundaryMs, {
      partial: options.partial,
      force: options.force,
    })
    if (!sealed) return

    const payload = await this.collector.serializeSealedWindow(sealed, {
      stoppedAtIso: options.stoppedAtIso,
    })

    // While isolation or migration is still pending or breaker is open, keep buffered in ring without writing
    if (state === 'unverified_pending_probe' || state === 'migration_pending' || this.breakerOpen) {
      this.enqueueWindow(payload)
      if (!this.probeTimer && !this.stopped) {
        this.scheduleIndependentProbe()
      }
      return
    }

    this.enqueueWindow(payload)
    await this.drainRingBuffer()
  }

  async drainRingBuffer(): Promise<void> {
    if (this.flushing) return
    if (this.storage.getIsolationState() !== 'ready') return

    this.flushing = true
    try {
      while (this.ring.length > 0 && !this.breakerOpen) {
        const next = this.ring[0]
        if (!next) break
        const prepared = this.applyRlPriorityShedding(next.payload, next.approxBytes, {
          projectedRingLen: this.ring.length,
          projectedRingBytes: this.ringBytes,
        })
        if (prepared.payload !== next.payload) {
          this.ringBytes = Math.max(0, this.ringBytes - next.approxBytes + prepared.approxBytes)
          next.payload = prepared.payload
          next.approxBytes = prepared.approxBytes
        }
        const writeStartedAt = this.now()
        try {
          const result = await withTimeout(
            this.storage.writeWindow(next.payload),
            this.flushTimeoutMs,
            'APM writeWindow',
          )
          this.lastFlushDurationMs = Math.max(0, this.now() - writeStartedAt)
          this.ring.shift()
          this.ringBytes = Math.max(0, this.ringBytes - next.approxBytes)
          this.consecutiveFailures = 0
          if (result.conflictDroppedRows > 0) {
            this.collector.recordNextWindowCompleteness({
              conflictDroppedRows: result.conflictDroppedRows,
            })
          }
        } catch (error) {
          this.lastFlushDurationMs = Math.max(0, this.now() - writeStartedAt)
          this.consecutiveFailures += 1
          this.collector.recordNextWindowCompleteness({ flushFailures: 1 })
          const scrubbed = sanitizeApmError(error, 'apm_flush_failed')
          logger.warn('APM window flush failed', {
            consecutiveFailures: this.consecutiveFailures,
            ringSize: this.ring.length,
            err: scrubbed,
          })
          if (this.consecutiveFailures >= this.failureThreshold) {
            this.openBreaker()
          }
          break
        }
      }
    } finally {
      this.flushing = false
    }
  }

  private async runMaintenanceTick(): Promise<void> {
    if (this.stopped || this.breakerOpen) return
    if (this.storage.getIsolationState() !== 'ready') return
    try {
      await this.storage.runMaintenance(this.now())
    } catch (error) {
      logger.warn('APM scheduled maintenance tick failed', {
        err: sanitizeApmError(error, 'apm_maintenance_tick_failed'),
      })
    }
  }

  /**
   * Graceful shutdown flush:
   * Fires the tiny `stopped_at = now()` heartbeat update immediately in parallel
   * ahead of the partial-window flush (`partial: true`) so rolling-deploy
   * `stopped_at` lands in a few milliseconds even on fast-exiting web pods.
   */
  async shutdown(): Promise<void> {
    if (this.stopped) return
    this.stopped = true

    if (this.flushScheduleTimer) {
      clearTimeout(this.flushScheduleTimer)
      this.flushScheduleTimer = null
    }
    if (this.probeTimer) {
      clearTimeout(this.probeTimer)
      this.probeTimer = null
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = null
    }

    const stoppedAtIso = new Date(this.now()).toISOString()

    if (this.storage.getIsolationState() === 'ready' && !this.breakerOpen) {
      const markStoppedPromise = withTimeout(
        this.storage.markInstanceStopped(this.collector.instanceId, stoppedAtIso),
        1_000,
        'APM markInstanceStopped',
      ).catch((error) => {
        logger.warn('APM shutdown markInstanceStopped failed', {
          err: sanitizeApmError(error, 'apm_shutdown_stop_mark_failed'),
        })
        safeReportApmError(error, 'apm.shutdown_stop_mark_failed')
      })

      const partialFlushPromise = this.rotateAndFlush(this.collector.getActiveBoundaryMs(), {
        partial: true,
        force: true,
        stoppedAtIso,
      }).catch((error) => {
        logger.warn('APM shutdown partial flush failed', {
          err: sanitizeApmError(error, 'apm_shutdown_flush_failed'),
        })
        safeReportApmError(error, 'apm.shutdown_flush_failed')
      })

      await Promise.allSettled([markStoppedPromise, partialFlushPromise])
    }
  }
}
