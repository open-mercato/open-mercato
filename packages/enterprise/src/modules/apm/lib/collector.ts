import { createHash, randomBytes } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import type {
  TelemetryHttpEvent,
  TelemetryJobEvent,
  TelemetryMetricPoint,
  TelemetryRateLimitEvent,
} from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from './config'
import {
  APM_HISTOGRAM_BUCKET_COUNT,
  createEmptyHistogram,
  observeHistogramMs,
  observeHistogramSeconds,
} from './histogram'
import {
  RateLimitOverrunAggregator,
  type ActiveRlWindow,
} from './rateLimitCollector'
import type { ResolvedRateLimitHashKey } from './rateLimitHashKey'
import type {
  ApmCompletenessInput,
  ApmHttpBucketInput,
  ApmInstanceHeartbeatInput,
  ApmInstanceRole,
  ApmSignalBucketInput,
  ApmSignalType,
  ApmTenantHealthInput,
  ApmWindowPayload,
} from './storage/types'

const ONE_MIN_MS = 60_000
const FIVE_MIN_MS = 300_000
const MAX_SIGNAL_SERIES = 250
const SERIALIZE_SLICE_SIZE = 250
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * OTel runtime metrics emitted by `packages/telemetry/src/runtime-metrics.ts`
 * when an OTel runtime is active. APM's `metricObserver` ignores these so
 * APM's own 10 s sampler remains the single runtime source with zero
 * double-counting or unit mixing in dual `OTel + APM` mode.
 */
const IGNORED_OTEL_RUNTIME_METRICS = new Set([
  'nodejs.eventloop.utilization',
  'nodejs.eventloop.delay.p50',
  'nodejs.eventloop.delay.p90',
  'nodejs.eventloop.delay.p99',
  'process.memory.usage',
  'v8js.memory.heap.used',
])

export function isIgnoredOtelRuntimeMetric(name: string): boolean {
  if (IGNORED_OTEL_RUNTIME_METRICS.has(name)) return true
  if (name.startsWith('nodejs.eventloop.')) return true
  return false
}

export function normalizeApmTenantId(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '__unscoped__'
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || !UUID_RE.test(trimmed)) return '__unscoped__'
  return trimmed
}

export function buildApmInstanceId(role: ApmInstanceRole, options?: { hostname?: string; pid?: number; bootId8?: string }): string {
  const host = (options?.hostname ?? osHostname() ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  const pid = options?.pid ?? process.pid
  const bootId8 = options?.bootId8 ?? randomBytes(4).toString('hex')
  return `${role}:${host}:${pid}:${bootId8}`
}

export function alignMinuteBoundaryMs(epochMs: number): number {
  return Math.floor(epochMs / ONE_MIN_MS) * ONE_MIN_MS
}

export function alignFiveMinuteBoundaryMs(epochMs: number): number {
  return Math.floor(epochMs / FIVE_MIN_MS) * FIVE_MIN_MS
}

function computeSeriesId(signalType: ApmSignalType, metricName: string, targetKey: string, variant: string): string {
  return createHash('sha256')
    .update(`${signalType}\0${metricName}\0${targetKey}\0${variant}`)
    .digest('hex')
    .slice(0, 16)
}

type HttpRouteAccumulator = {
  routeKey: string
  moduleId: string
  reqCount: number
  okCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  apdexS: number
  apdexT: number
  apdexF: number
  bucketsAll: number[]
  bucketsOk: number[]
}

type SignalAccumulator = {
  seriesId: string
  signalType: ApmSignalType
  metricName: string
  targetKey: string
  variant: string
  sampleCount: number
  valSum: number
  valMin: number
  valMax: number
  hist: number[] | null
}

type TenantAccumulator = {
  tenantId: string
  reqCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  bucketsAll: number[]
  queueJobs: number
  queueFailed: number
  queueMsSum: number
}

type ActiveMinuteWindow = {
  boundaryMs: number
  http: Map<string, HttpRouteAccumulator>
  signals: Map<string, SignalAccumulator>
  droppedEvents: number
  routeOverflowHits: number
  tenantOverflowHits: number
  flushFailuresCarry: number
  conflictDroppedCarry: number
  breakerOpenSecondsCarry: number
  rlShedRowsCarry: number
}

type ActiveTenantWindow = {
  boundaryMs: number
  tenants: Map<string, TenantAccumulator>
}

export type SealedApmWindow = {
  boundaryMs: number
  partial: boolean
  minuteWindow: ActiveMinuteWindow
  tenantWindow: ActiveTenantWindow | null
  rlWindow: ActiveRlWindow
  capturedAtMs: number
}

function createMinuteWindow(boundaryMs: number): ActiveMinuteWindow {
  return {
    boundaryMs,
    http: new Map(),
    signals: new Map(),
    droppedEvents: 0,
    routeOverflowHits: 0,
    tenantOverflowHits: 0,
    flushFailuresCarry: 0,
    conflictDroppedCarry: 0,
    breakerOpenSecondsCarry: 0,
    rlShedRowsCarry: 0,
  }
}

function createTenantWindow(boundaryMs: number): ActiveTenantWindow {
  return {
    boundaryMs,
    tenants: new Map(),
  }
}

function createEmptyTenantAccumulator(tenantId: string): TenantAccumulator {
  return {
    tenantId,
    reqCount: 0,
    err5xxCount: 0,
    conflict409Count: 0,
    sloMet: 0,
    sloTotal: 0,
    bucketsAll: createEmptyHistogram(),
    queueJobs: 0,
    queueFailed: 0,
    queueMsSum: 0,
  }
}

function classifyMetricPoint(point: TelemetryMetricPoint): {
  signalType: ApmSignalType
  targetKey: string
  variant: string
  useHistogram: boolean
  histogramUnitIsSeconds: boolean
} | null {
  const name = point.name
  if (name === 'om.ratelimit.overruns') return null
  if (isIgnoredOtelRuntimeMetric(name)) return null

  const labels = point.labels ?? {}
  if (name.startsWith('apm.runtime.')) {
    return {
      signalType: 'runtime',
      targetKey: String(labels.target ?? 'process'),
      variant: String(labels.variant ?? ''),
      useHistogram: false,
      histogramUnitIsSeconds: false,
    }
  }
  if (name.startsWith('om.db.pool.')) {
    return {
      signalType: 'db_pool',
      targetKey: String(labels.pool ?? 'main'),
      variant: String(labels.state ?? ''),
      useHistogram: false,
      histogramUnitIsSeconds: false,
    }
  }
  if (name.startsWith('om.db.replica.') || name === 'om.db.read_routing.decisions') {
    return {
      signalType: 'db_replica',
      targetKey: String(labels.pool ?? labels.replica ?? labels.target ?? 'replica'),
      variant: String(labels.decision ?? labels.route ?? labels.outcome ?? ''),
      useHistogram: false,
      histogramUnitIsSeconds: false,
    }
  }
  if (name.startsWith('om.cache.')) {
    return {
      signalType: 'cache',
      targetKey: String(labels.op ?? labels.strategy ?? 'default'),
      variant: String(labels.outcome ?? ''),
      useHistogram: point.kind === 'histogram',
      histogramUnitIsSeconds: (point.unit ?? 's') === 's',
    }
  }
  if (name.startsWith('om.queue.')) {
    return {
      signalType: 'queue',
      targetKey: String(labels['queue.name'] ?? labels.queue ?? 'default'),
      variant: String(labels.outcome ?? ''),
      useHistogram: point.kind === 'histogram',
      histogramUnitIsSeconds: (point.unit ?? 's') === 's',
    }
  }
  if (name.startsWith('om.encryption.')) {
    return {
      signalType: 'encryption',
      targetKey: String(labels.operation ?? labels.target ?? 'dek_cache'),
      variant: String(labels.outcome ?? labels.state ?? ''),
      useHistogram: false,
      histogramUnitIsSeconds: false,
    }
  }
  if (name.startsWith('om.enricher.')) {
    return {
      signalType: 'enricher',
      targetKey: String(labels.enricher ?? labels.target ?? 'default'),
      variant: String(labels.outcome ?? ''),
      useHistogram: point.kind === 'histogram',
      histogramUnitIsSeconds: (point.unit ?? 's') === 's',
    }
  }
  if (name.includes('conflict')) {
    return {
      signalType: 'conflict',
      targetKey: String(labels.entity ?? labels.route ?? 'default'),
      variant: String(labels.outcome ?? ''),
      useHistogram: false,
      histogramUnitIsSeconds: false,
    }
  }
  if (name.startsWith('om.')) {
    return {
      signalType: 'command',
      targetKey: String(labels.module ?? labels.command ?? labels.target ?? 'default'),
      variant: String(labels.outcome ?? ''),
      useHistogram: point.kind === 'histogram',
      histogramUnitIsSeconds: (point.unit ?? 's') === 's',
    }
  }
  return null
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

export type ApmCollectorOptions = {
  config: ApmConfig
  role: ApmInstanceRole
  hostname?: string
  pid?: number
  bootId8?: string
  now?: () => number
  initialRlHashKey?: ResolvedRateLimitHashKey | null
}

export class ApmCollector {
  readonly instanceId: string
  readonly role: ApmInstanceRole
  readonly hostname: string
  readonly pid: number
  readonly startedAtIso: string
  private readonly config: ApmConfig
  private readonly now: () => number
  private readonly rlAggregator: RateLimitOverrunAggregator
  private activeMinute: ActiveMinuteWindow
  private activeTenant: ActiveTenantWindow
  private lastRotatedBoundaryMs = -1
  private lastTenantFlushedBoundaryMs = -1

  constructor(options: ApmCollectorOptions) {
    this.config = options.config
    this.role = options.role
    this.hostname = (options.hostname ?? osHostname() ?? 'unknown').slice(0, 128)
    this.pid = options.pid ?? process.pid
    this.now = options.now ?? Date.now
    const bootNow = this.now()
    this.startedAtIso = new Date(bootNow).toISOString()
    this.instanceId = buildApmInstanceId(this.role, {
      hostname: this.hostname,
      pid: this.pid,
      bootId8: options.bootId8,
    })
    this.rlAggregator = new RateLimitOverrunAggregator(this.config, options.initialRlHashKey ?? null)
    this.activeMinute = createMinuteWindow(alignMinuteBoundaryMs(bootNow))
    this.activeTenant = createTenantWindow(alignFiveMinuteBoundaryMs(bootNow))
  }

  setRateLimitHashKey(key: ResolvedRateLimitHashKey | null): void {
    this.rlAggregator.setResolvedKey(key)
  }

  hasRateLimitHashKey(): boolean {
    return this.rlAggregator.hasResolvedKey()
  }

  recordRateLimit(event: TelemetryRateLimitEvent): void {
    this.rlAggregator.record(event)
  }

  getActiveBoundaryMs(): number {
    return this.activeMinute.boundaryMs
  }

  getLastRotatedBoundaryMs(): number {
    return this.lastRotatedBoundaryMs
  }

  /**
   * Carry T's flush failure / conflict / breaker stats onto T+1 (reset every
   * window, never cumulative — fixes PoC-3).
   */
  recordNextWindowCompleteness(delta: {
    flushFailures?: number
    conflictDroppedRows?: number
    breakerOpenSeconds?: number
    droppedEvents?: number
    rlShedRows?: number
  }): void {
    if (delta.flushFailures) this.activeMinute.flushFailuresCarry += delta.flushFailures
    if (delta.conflictDroppedRows) this.activeMinute.conflictDroppedCarry += delta.conflictDroppedRows
    if (delta.breakerOpenSeconds) this.activeMinute.breakerOpenSecondsCarry += delta.breakerOpenSeconds
    if (delta.droppedEvents) this.activeMinute.droppedEvents += delta.droppedEvents
    if (delta.rlShedRows) this.activeMinute.rlShedRowsCarry += delta.rlShedRows
  }

  private getOrCreateTenantAccumulator(rawTenantId: string | null | undefined): TenantAccumulator {
    const normalized = normalizeApmTenantId(rawTenantId)
    let acc = this.activeTenant.tenants.get(normalized)
    if (acc) return acc
    const syntheticCount =
      (this.activeTenant.tenants.has('__unscoped__') ? 1 : 0)
      + (this.activeTenant.tenants.has('__other__') ? 1 : 0)
    const realTenantCount = this.activeTenant.tenants.size - syntheticCount
    if (
      normalized !== '__unscoped__'
      && normalized !== '__other__'
      && realTenantCount >= this.config.maxTenants
    ) {
      this.activeMinute.tenantOverflowHits += 1
      let other = this.activeTenant.tenants.get('__other__')
      if (!other) {
        other = createEmptyTenantAccumulator('__other__')
        this.activeTenant.tenants.set('__other__', other)
      }
      return other
    }
    acc = createEmptyTenantAccumulator(normalized)
    this.activeTenant.tenants.set(normalized, acc)
    return acc
  }

  recordHttp(event: TelemetryHttpEvent): void {
    const method = (event.method || 'GET').toUpperCase()
    const rawRoute = event.route || '/'
    const candidateKey = `${method} ${rawRoute}`
    const durationMs = Number.isFinite(event.durationMs) && event.durationMs >= 0 ? event.durationMs : 0
    const status = Number.isFinite(event.status) ? Math.trunc(event.status) : 500
    const moduleId = event.moduleId ?? ''

    let routeAcc = this.activeMinute.http.get(candidateKey)
    if (!routeAcc) {
      if (this.activeMinute.http.size >= this.config.maxRoutes) {
        this.activeMinute.routeOverflowHits += 1
        routeAcc = this.activeMinute.http.get('__other__')
        if (!routeAcc) {
          routeAcc = {
            routeKey: '__other__',
            moduleId: '',
            reqCount: 0,
            okCount: 0,
            err5xxCount: 0,
            conflict409Count: 0,
            sloMet: 0,
            sloTotal: 0,
            apdexS: 0,
            apdexT: 0,
            apdexF: 0,
            bucketsAll: createEmptyHistogram(),
            bucketsOk: createEmptyHistogram(),
          }
          this.activeMinute.http.set('__other__', routeAcc)
        }
      } else {
        routeAcc = {
          routeKey: candidateKey,
          moduleId,
          reqCount: 0,
          okCount: 0,
          err5xxCount: 0,
          conflict409Count: 0,
          sloMet: 0,
          sloTotal: 0,
          apdexS: 0,
          apdexT: 0,
          apdexF: 0,
          bucketsAll: createEmptyHistogram(),
          bucketsOk: createEmptyHistogram(),
        }
        this.activeMinute.http.set(candidateKey, routeAcc)
      }
    }

    const isOk = status >= 200 && status < 400
    const is4xx = status >= 400 && status < 500
    const is409 = status === 409
    const is5xx = status >= 500

    routeAcc.reqCount += 1
    if (isOk) routeAcc.okCount += 1
    if (is5xx) routeAcc.err5xxCount += 1
    if (is409) routeAcc.conflict409Count += 1
    observeHistogramMs(routeAcc.bucketsAll, durationMs)
    if (isOk) {
      observeHistogramMs(routeAcc.bucketsOk, durationMs)
    }

    // SLO excludes 4xx (including 409 conflicts tracked separately)
    if (!is4xx) {
      routeAcc.sloTotal += 1
      if (!is5xx && durationMs <= this.config.sloLatencyMs) {
        routeAcc.sloMet += 1
      }
    }

    // Apdex: T = sloLatencyMs (300 ms for GET/HEAD when default 500 ms), 409 excluded from Frustrated
    const apdexT = method === 'GET' || method === 'HEAD'
      ? Math.min(300, this.config.sloLatencyMs)
      : this.config.sloLatencyMs
    if (is5xx) {
      routeAcc.apdexF += 1
    } else if (durationMs <= apdexT) {
      routeAcc.apdexS += 1
    } else if (is409 || durationMs <= 4 * apdexT) {
      routeAcc.apdexT += 1
    } else {
      routeAcc.apdexF += 1
    }

    // Tenant Health (HTTP)
    if (this.config.tenantAttribution === 'health') {
      const tenantAcc = this.getOrCreateTenantAccumulator(event.tenantId)
      tenantAcc.reqCount += 1
      if (is5xx) tenantAcc.err5xxCount += 1
      if (is409) tenantAcc.conflict409Count += 1
      if (!is4xx) {
        tenantAcc.sloTotal += 1
        if (!is5xx && durationMs <= this.config.sloLatencyMs) {
          tenantAcc.sloMet += 1
        }
      }
      observeHistogramMs(tenantAcc.bucketsAll, durationMs)
    }
  }

  recordJob(event: TelemetryJobEvent): void {
    const durationMs = Number.isFinite(event.durationMs) && event.durationMs >= 0 ? event.durationMs : 0
    const failed = event.outcome === 'failed'

    // Record queue job count signal regardless of tenant attribution mode
    this.recordSignalValue({
      signalType: 'queue',
      metricName: 'apm.queue.jobs',
      targetKey: event.queueName || 'default',
      variant: failed ? 'failed' : 'ok',
      value: 1,
      useHistogram: false,
      histogramUnitIsSeconds: false,
    })

    if (this.config.tenantAttribution === 'health') {
      const tenantAcc = this.getOrCreateTenantAccumulator(event.tenantId)
      tenantAcc.queueJobs += 1
      if (failed) tenantAcc.queueFailed += 1
      tenantAcc.queueMsSum += durationMs
    }
  }

  recordMetric(point: TelemetryMetricPoint): void {
    if (!Number.isFinite(point.value)) return
    const classified = classifyMetricPoint(point)
    if (!classified) return
    this.recordSignalValue({
      signalType: classified.signalType,
      metricName: point.name,
      targetKey: classified.targetKey,
      variant: classified.variant,
      value: point.value,
      useHistogram: classified.useHistogram,
      histogramUnitIsSeconds: classified.histogramUnitIsSeconds,
    })
  }

  recordRuntimeGauge(metricName: string, value: number, targetKey = 'process', variant = ''): void {
    if (!Number.isFinite(value)) return
    this.recordSignalValue({
      signalType: 'runtime',
      metricName,
      targetKey,
      variant,
      value,
      useHistogram: false,
      histogramUnitIsSeconds: false,
    })
  }

  private recordSignalValue(input: {
    signalType: ApmSignalType
    metricName: string
    targetKey: string
    variant: string
    value: number
    useHistogram: boolean
    histogramUnitIsSeconds: boolean
  }): void {
    const seriesId = computeSeriesId(input.signalType, input.metricName, input.targetKey, input.variant)
    let acc = this.activeMinute.signals.get(seriesId)
    if (!acc) {
      if (this.activeMinute.signals.size >= MAX_SIGNAL_SERIES) {
        this.activeMinute.droppedEvents += 1
        return
      }
      acc = {
        seriesId,
        signalType: input.signalType,
        metricName: input.metricName,
        targetKey: input.targetKey,
        variant: input.variant,
        sampleCount: 0,
        valSum: 0,
        valMin: input.value,
        valMax: input.value,
        hist: input.useHistogram ? createEmptyHistogram() : null,
      }
      this.activeMinute.signals.set(seriesId, acc)
    }

    acc.sampleCount += 1
    acc.valSum += input.value
    if (input.value < acc.valMin) acc.valMin = input.value
    if (input.value > acc.valMax) acc.valMax = input.value
    if (acc.hist) {
      if (input.histogramUnitIsSeconds) {
        observeHistogramSeconds(acc.hist, input.value)
      } else {
        observeHistogramMs(acc.hist, input.value)
      }
    }
  }

  /**
   * Monotonic scheduled-boundary rotation (fixes PoC-5):
   * - Normal minute rotation ignores duplicate/early calls where `expectedBoundaryMs <= lastRotatedBoundaryMs`.
   * - Shutdown partial rotation (`force: true, partial: true`) seals the trailing active window once.
   */
  rotate(
    expectedBoundaryMs: number,
    options: { partial?: boolean; force?: boolean } = {},
  ): SealedApmWindow | null {
    const partial = options.partial === true
    const force = options.force === true

    if (!force && expectedBoundaryMs <= this.lastRotatedBoundaryMs) {
      return null
    }

    const sealedMinute = this.activeMinute
    const nowMs = this.now()
    const nextMinuteBoundary = Math.max(
      sealedMinute.boundaryMs + ONE_MIN_MS,
      alignMinuteBoundaryMs(nowMs),
    )

    // O(1) reference swap
    this.activeMinute = createMinuteWindow(nextMinuteBoundary)
    this.lastRotatedBoundaryMs = Math.max(this.lastRotatedBoundaryMs, expectedBoundaryMs)

    // Seal 5m tenant window when we crossed its 5m boundary OR during forced shutdown flush
    const currentFiveMinBoundary = alignFiveMinuteBoundaryMs(nowMs)
    let sealedTenant: ActiveTenantWindow | null = null
    if (
      this.config.tenantAttribution === 'health'
      && this.activeTenant.tenants.size > 0
      && (
        force
        || (
          currentFiveMinBoundary > this.activeTenant.boundaryMs
          && this.activeTenant.boundaryMs > this.lastTenantFlushedBoundaryMs
        )
      )
    ) {
      sealedTenant = this.activeTenant
      this.lastTenantFlushedBoundaryMs = Math.max(this.lastTenantFlushedBoundaryMs, sealedTenant.boundaryMs)
      this.activeTenant = createTenantWindow(Math.max(sealedTenant.boundaryMs + FIVE_MIN_MS, currentFiveMinBoundary))
    } else if (currentFiveMinBoundary > this.activeTenant.boundaryMs && this.activeTenant.tenants.size === 0) {
      // Advance idle 5-minute window boundary without emitting an empty sealed tenant window
      this.activeTenant = createTenantWindow(currentFiveMinBoundary)
    }

    const sealedRl = this.rlAggregator.rotate()

    return {
      boundaryMs: sealedMinute.boundaryMs,
      partial,
      minuteWindow: sealedMinute,
      tenantWindow: sealedTenant,
      rlWindow: sealedRl,
      capturedAtMs: nowMs,
    }
  }

  /**
   * Yield-sliced serialization (`250` entries/slice via `setImmediate`) so
   * high-cardinality flushes never stall the event loop.
   */
  async serializeSealedWindow(
    sealed: SealedApmWindow,
    options?: { stoppedAtIso?: string | null },
  ): Promise<ApmWindowPayload> {
    const bucketIso = new Date(sealed.boundaryMs).toISOString()
    const httpBuckets: ApmHttpBucketInput[] = []
    let sliceCount = 0

    for (const acc of sealed.minuteWindow.http.values()) {
      httpBuckets.push({
        bucketTs: bucketIso,
        instanceId: this.instanceId,
        routeKey: acc.routeKey,
        moduleId: acc.moduleId,
        reqCount: acc.reqCount,
        okCount: acc.okCount,
        err5xxCount: acc.err5xxCount,
        conflict409Count: acc.conflict409Count,
        sloMet: acc.sloMet,
        sloTotal: acc.sloTotal,
        apdexS: acc.apdexS,
        apdexT: acc.apdexT,
        apdexF: acc.apdexF,
        bucketsAll: acc.bucketsAll,
        bucketsOk: acc.bucketsOk,
        partial: sealed.partial,
      })
      sliceCount += 1
      if (sliceCount % SERIALIZE_SLICE_SIZE === 0) {
        await yieldImmediate()
      }
    }

    const signalBuckets: ApmSignalBucketInput[] = []
    for (const acc of sealed.minuteWindow.signals.values()) {
      signalBuckets.push({
        bucketTs: bucketIso,
        instanceId: this.instanceId,
        seriesId: acc.seriesId,
        signalType: acc.signalType,
        metricName: acc.metricName,
        targetKey: acc.targetKey,
        variant: acc.variant,
        sampleCount: acc.sampleCount,
        valSum: acc.valSum,
        valMin: acc.valMin,
        valMax: acc.valMax,
        hist: acc.hist,
        partial: sealed.partial,
      })
      sliceCount += 1
      if (sliceCount % SERIALIZE_SLICE_SIZE === 0) {
        await yieldImmediate()
      }
    }

    const tenantHealthBuckets: ApmTenantHealthInput[] = []
    if (sealed.tenantWindow) {
      const tenantBucketIso = new Date(sealed.tenantWindow.boundaryMs).toISOString()
      for (const acc of sealed.tenantWindow.tenants.values()) {
        tenantHealthBuckets.push({
          bucketTs: tenantBucketIso,
          instanceId: this.instanceId,
          tenantId: acc.tenantId,
          reqCount: acc.reqCount,
          err5xxCount: acc.err5xxCount,
          conflict409Count: acc.conflict409Count,
          sloMet: acc.sloMet,
          sloTotal: acc.sloTotal,
          bucketsAll: acc.bucketsAll,
          queueJobs: acc.queueJobs,
          queueFailed: acc.queueFailed,
          queueMsSum: acc.queueMsSum,
        })
        sliceCount += 1
        if (sliceCount % SERIALIZE_SLICE_SIZE === 0) {
          await yieldImmediate()
        }
      }
    }

    const serializedRl = this.rlAggregator.serializeSealedWindow(
      sealed.rlWindow,
      bucketIso,
      this.instanceId,
      sealed.partial,
    )

    const mw = sealed.minuteWindow
    const hasCompleteness =
      mw.droppedEvents > 0
      || mw.flushFailuresCarry > 0
      || mw.breakerOpenSecondsCarry > 0
      || mw.routeOverflowHits > 0
      || mw.tenantOverflowHits > 0
      || mw.conflictDroppedCarry > 0
      || serializedRl.rlOverflowHits > 0
      || serializedRl.rlShedRows > 0
      || mw.rlShedRowsCarry > 0

    const completeness: ApmCompletenessInput | null = hasCompleteness
      ? {
          bucketTs: bucketIso,
          instanceId: this.instanceId,
          droppedEvents: mw.droppedEvents,
          flushFailures: mw.flushFailuresCarry,
          breakerOpenSeconds: mw.breakerOpenSecondsCarry,
          routeOverflowHits: mw.routeOverflowHits,
          tenantOverflowHits: mw.tenantOverflowHits,
          conflictDroppedRows: mw.conflictDroppedCarry,
          rlOverflowHits: serializedRl.rlOverflowHits,
          rlShedRows: mw.rlShedRowsCarry + serializedRl.rlShedRows,
        }
      : null

    const heartbeat: ApmInstanceHeartbeatInput = {
      instanceId: this.instanceId,
      role: this.role,
      hostname: this.hostname,
      pid: this.pid,
      appVersion: this.config.appVersion,
      startedAt: this.startedAtIso,
      lastSeenAt: new Date(sealed.capturedAtMs).toISOString(),
      stoppedAt: options?.stoppedAtIso ?? null,
    }

    return {
      httpBuckets,
      signalBuckets,
      tenantHealthBuckets,
      rlBuckets: serializedRl.rlBuckets,
      rlOffenders: serializedRl.rlOffenders,
      completeness,
      heartbeat,
    }
  }

  /**
   * Approximate tracked memory footprint (bytes) of active maps + histograms.
   */
  estimateActiveMemoryBytes(): number {
    // Each route entry holds ~44 int4 histogram numbers + strings (~600 B)
    const httpBytes = this.activeMinute.http.size * (240 + APM_HISTOGRAM_BUCKET_COUNT * 16)
    // Each signal entry holds scalars + optional 22-int histogram (~380 B)
    const signalBytes = this.activeMinute.signals.size * 380
    // Each tenant entry holds 1 histogram + scalars (~480 B)
    const tenantBytes = this.activeTenant.tenants.size * (200 + APM_HISTOGRAM_BUCKET_COUNT * 8)
    const rlBytes = this.rlAggregator.estimateActiveMemoryBytes()
    return httpBytes + signalBytes + tenantBytes + rlBytes
  }
}

export function estimatePayloadBytes(payload: ApmWindowPayload): number {
  return (
    payload.httpBuckets.length * 420
    + payload.signalBuckets.length * 320
    + payload.tenantHealthBuckets.length * 360
    + (payload.rlBuckets?.length ?? 0) * 360
    + (payload.rlOffenders?.length ?? 0) * 280
    + (payload.completeness ? 180 : 0)
    + 240
  )
}

export function countPayloadEvents(payload: ApmWindowPayload): number {
  let total = 0
  for (const h of payload.httpBuckets) total += h.reqCount
  for (const s of payload.signalBuckets) total += s.sampleCount
  for (const t of payload.tenantHealthBuckets) total += t.queueJobs
  if (payload.rlBuckets) {
    for (const b of payload.rlBuckets) {
      total += b.limited429Count + b.failClosed503Count + b.failOpenDegradedCount
    }
  }
  return Math.max(1, total)
}
