const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/

export const WATCHDOG_DEFAULTS = { windowSeconds: 120, maxErrorRate: 0.2, minRequests: 100, pollSeconds: 15, blindFactor: 2 }

function selector(runId, extra = '') {
  if (!RUN_ID_PATTERN.test(String(runId))) throw new Error('[perf] run id is not safe to use in a Prometheus selector')
  return `k6_http_reqs_total{run_id="${runId}"${extra ? `,${extra}` : ''}}`
}

export function watchdogQueries(runId, windowSeconds) {
  const window = `[${Math.round(windowSeconds)}s]`
  return {
    requests: `sum(increase(${selector(runId)}${window}))`,
    failed: `sum(increase(${selector(runId, 'expected_response="false"')}${window}))`,
    byStatus: `sum by (status) (increase(${selector(runId)}${window}))`,
    total: `sum(${selector(runId)})`,
    measured: `sum(${selector(runId, 'measured="1"')})`,
  }
}

export async function promInstant(baseUrl, expr, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const params = new URLSearchParams({ query: expr })
  const response = await fetchImpl(`${baseUrl}/api/v1/query?${params}`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`[perf] prometheus HTTP ${response.status}`)
  const payload = await response.json()
  if (payload.status !== 'success') throw new Error(`[perf] prometheus error ${payload.error ?? 'unknown'}`)
  return payload.data.result.map((series) => ({ metric: series.metric ?? {}, value: Number(series.value?.[1]) }))
}

function scalar(result) {
  const value = result[0]?.value
  return Number.isFinite(value) ? value : null
}

export async function readWatchdogSample(query, runId, windowSeconds) {
  const queries = watchdogQueries(runId, windowSeconds)
  const total = scalar(await query(queries.total))
  if (total === null) return { seen: false }
  const requests = scalar(await query(queries.requests)) ?? 0
  const failed = scalar(await query(queries.failed)) ?? 0
  const measured = scalar(await query(queries.measured)) ?? 0
  return { seen: true, total, requests, failed, measured }
}

export function evaluateWatchdog(state, sample, settings, nowMs) {
  const next = { ...state }
  const elapsedSeconds = (nowMs - state.startedAtMs) / 1000
  if (!sample?.seen) {
    if (next.blindSinceMs === null) next.blindSinceMs = nowMs
    const blindSeconds = (nowMs - next.blindSinceMs) / 1000
    if (blindSeconds >= settings.windowSeconds * settings.blindFactor) {
      return { state: next, abort: { rule: 'watchdog-blind', windowSeconds: Math.round(blindSeconds), errorRate: null, requests: null } }
    }
    return { state: next, abort: null }
  }
  next.blindSinceMs = null
  next.lastTotal = sample.total
  const errorRate = sample.requests > 0 ? sample.failed / sample.requests : 0
  const windowCovered = elapsedSeconds >= settings.windowSeconds
  if (windowCovered && sample.requests >= settings.minRequests && errorRate > settings.maxErrorRate) {
    return { state: next, abort: { rule: 'error-rate', windowSeconds: settings.windowSeconds, errorRate, requests: Math.round(sample.requests) } }
  }
  const measuredStarted = !state.measuredSeen && sample.measured > 0
  if (measuredStarted) next.measuredSeen = true
  return { state: next, abort: null, measuredStarted, totalAtSample: sample.total }
}

export function createWatchdog({ query, runId, settings: overrides = {}, onAbort, onMeasured, log = () => undefined, now = () => Date.now() }) {
  const settings = { ...WATCHDOG_DEFAULTS, ...overrides }
  let state = { startedAtMs: now(), blindSinceMs: null, measuredSeen: false, lastTotal: null }
  let timer = null
  let busy = false
  let stopped = false
  let result = null

  async function statusCounts() {
    try {
      const rows = await query(watchdogQueries(runId, settings.windowSeconds).byStatus)
      return Object.fromEntries(rows.filter((row) => Number.isFinite(row.value) && row.value >= 0.5).map((row) => [row.metric.status ?? 'unknown', Math.round(row.value)]))
    } catch {
      return null
    }
  }

  async function tick() {
    if (stopped || busy) return result
    busy = true
    try {
      let sample = null
      try {
        sample = await readWatchdogSample(query, runId, settings.windowSeconds)
      } catch (error) {
        log(`watchdog could not read Prometheus (${error.message})`)
      }
      const evaluation = evaluateWatchdog(state, sample, settings, now())
      state = evaluation.state
      if (evaluation.measuredStarted && onMeasured) await onMeasured({ at: new Date(now()).toISOString(), requestsBefore: Math.round(evaluation.totalAtSample ?? 0) })
      if (evaluation.abort && !result) {
        result = { ...evaluation.abort, at: new Date(now()).toISOString(), statusCounts: evaluation.abort.rule === 'error-rate' ? await statusCounts() : null }
        stopped = true
        if (onAbort) await onAbort(result)
      }
    } finally {
      busy = false
    }
    return result
  }

  function start() {
    state = { ...state, startedAtMs: now() }
    timer = setInterval(() => {
      tick().catch((error) => log(`watchdog tick failed (${error.message})`))
    }, settings.pollSeconds * 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
    return result
  }

  return { start, stop, tick, settings, abortResult: () => result }
}

export function describeSafetyAbort(abort) {
  if (!abort) return null
  if (abort.rule === 'watchdog-blind') return `the watchdog could not read k6 metrics from Prometheus for ${abort.windowSeconds} s and stopped the run rather than leave it unguarded`
  const statuses = abort.statusCounts ? ` (statuses ${Object.entries(abort.statusCounts).map(([status, count]) => `${status}: ${count}`).join(', ')})` : ''
  return `run-wide error rate ${(abort.errorRate * 100).toFixed(1)}% over ${abort.requests} requests in the last ${abort.windowSeconds} s${statuses}`
}
