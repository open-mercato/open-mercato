import { monitorEventLoopDelay, performance, type EventLoopUtilization, type IntervalHistogram } from 'node:perf_hooks'
import * as v8 from 'node:v8'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  collectTelemetryMetrics,
  getTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmCollector } from './collector'
import { sanitizeApmError } from './redact'

const logger = createLogger('apm').child({ component: 'sampler' })
const DEFAULT_SAMPLE_INTERVAL_MS = 10_000
const MB = 1024 * 1024

export type ApmRuntimeSamplerOptions = {
  collector: ApmCollector
  intervalMs?: number
  hasActiveOtelRuntime?: () => boolean
  pullCollectors?: (onError?: (error: Error) => void) => void
}

export class ApmRuntimeSampler {
  private readonly collector: ApmCollector
  private readonly intervalMs: number
  private readonly hasActiveOtelRuntime: () => boolean
  private readonly pullCollectors: (onError?: (error: Error) => void) => void
  private timer: ReturnType<typeof setInterval> | null = null
  private eld: IntervalHistogram | null = null
  private prevElu: EventLoopUtilization | null = null
  private prevCpu: NodeJS.CpuUsage | null = null
  private prevWallMs = 0

  constructor(options: ApmRuntimeSamplerOptions) {
    this.collector = options.collector
    this.intervalMs = options.intervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
    this.hasActiveOtelRuntime = options.hasActiveOtelRuntime ?? (() => Boolean(getTelemetryRuntime()))
    this.pullCollectors = options.pullCollectors ?? collectTelemetryMetrics
  }

  start(): void {
    if (this.timer) return
    try {
      this.eld = monitorEventLoopDelay({ resolution: 20 })
      this.eld.enable()
    } catch (error) {
      logger.warn('Failed to enable event loop delay monitor', {
        err: sanitizeApmError(error, 'eld_init_failed'),
      })
      this.eld = null
    }
    this.prevElu = performance.eventLoopUtilization()
    this.prevCpu = process.cpuUsage()
    this.prevWallMs = Date.now()

    this.timer = setInterval(() => {
      this.sampleOnce()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  sampleOnce(): void {
    try {
      const nowMs = Date.now()

      if (this.eld) {
        const p50Ms = this.eld.percentile(50) / 1e6
        const p90Ms = this.eld.percentile(90) / 1e6
        const p99Ms = this.eld.percentile(99) / 1e6
        this.eld.reset()
        if (Number.isFinite(p50Ms)) {
          this.collector.recordRuntimeGauge('apm.runtime.eventloop.delay.p50', p50Ms)
        }
        if (Number.isFinite(p90Ms)) {
          this.collector.recordRuntimeGauge('apm.runtime.eventloop.delay.p90', p90Ms)
        }
        if (Number.isFinite(p99Ms)) {
          this.collector.recordRuntimeGauge('apm.runtime.eventloop.delay.p99', p99Ms)
        }
      }

      const currentElu = performance.eventLoopUtilization()
      if (this.prevElu) {
        const deltaElu = performance.eventLoopUtilization(currentElu, this.prevElu)
        if (Number.isFinite(deltaElu.utilization)) {
          this.collector.recordRuntimeGauge('apm.runtime.eventloop.utilization', deltaElu.utilization * 100)
        }
      }
      this.prevElu = currentElu

      const mem = process.memoryUsage()
      this.collector.recordRuntimeGauge('apm.runtime.heap.used_mb', mem.heapUsed / MB)
      this.collector.recordRuntimeGauge('apm.runtime.heap.total_mb', mem.heapTotal / MB)
      this.collector.recordRuntimeGauge('apm.runtime.rss_mb', mem.rss / MB)

      try {
        const spaces = v8.getHeapSpaceStatistics()
        let oldSpaceUsedBytes = 0
        for (const space of spaces) {
          if (space.space_name === 'old_space') {
            oldSpaceUsedBytes = space.space_used_size
            break
          }
        }
        if (oldSpaceUsedBytes > 0) {
          this.collector.recordRuntimeGauge('apm.runtime.heap.old_space_mb', oldSpaceUsedBytes / MB)
        }
      } catch {
        // Heap space statistics are best-effort.
      }

      const currentCpu = process.cpuUsage()
      if (this.prevCpu && this.prevWallMs > 0) {
        const elapsedUs = Math.max(1_000, (nowMs - this.prevWallMs) * 1_000)
        const deltaUs = (currentCpu.user - this.prevCpu.user) + (currentCpu.system - this.prevCpu.system)
        const cpuPct = Math.max(0, (deltaUs / elapsedUs) * 100)
        if (Number.isFinite(cpuPct)) {
          this.collector.recordRuntimeGauge('apm.runtime.cpu.pct', cpuPct)
        }
      }
      this.prevCpu = currentCpu
      this.prevWallMs = nowMs

      // Pull built-in OSS metric collectors ONLY when OTel is NOT active so at
      // most one puller runs at a time and draining collectors are never split.
      if (!this.hasActiveOtelRuntime()) {
        this.pullCollectors((error) => {
          logger.warn('APM collector pull error', {
            err: sanitizeApmError(error, 'collector_pull_failed'),
          })
        })
      }
    } catch (error) {
      logger.warn('APM runtime sample tick failed', {
        err: sanitizeApmError(error, 'runtime_sample_failed'),
      })
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.eld) {
      try {
        this.eld.disable()
      } catch {
        // Ignore teardown error
      }
      this.eld = null
    }
  }
}
