import { existsSync } from 'node:fs'
import { forEachLine } from './lines.mjs'
import { summarize, countAbove, SAMPLE_RULES } from './stats.mjs'

const ACCESS_LOGGER_PREFIX = 'http.log.access'

export function parsePerfTag(value) {
  if (typeof value !== 'string' || value === '') return null
  const measuredAt = value.lastIndexOf('|')
  if (measuredAt <= 0) return null
  const stepAt = value.lastIndexOf('|', measuredAt - 1)
  if (stepAt <= 0) return null
  return { name: value.slice(0, stepAt), step: value.slice(stepAt + 1, measuredAt), measured: value.slice(measuredAt + 1) === '1' }
}

function headerPerfTag(entry) {
  const headers = entry.request?.headers
  if (!headers) return ''
  const value = headers['X-Perf-Tag'] ?? headers['x-perf-tag']
  return Array.isArray(value) ? value[0] ?? '' : value ?? ''
}

export function parseAccessLine(line) {
  if (!line.includes(ACCESS_LOGGER_PREFIX)) return null
  const start = line.indexOf('{')
  if (start < 0) return null
  let entry
  try {
    entry = JSON.parse(line.slice(start))
  } catch {
    return { malformed: true }
  }
  if (typeof entry?.logger !== 'string' || !entry.logger.startsWith(ACCESS_LOGGER_PREFIX)) return null
  const durationMs = Number(entry.duration) * 1000
  if (!Number.isFinite(durationMs)) return { malformed: true }
  return {
    ts: Number(entry.ts),
    durationMs,
    status: Number(entry.status),
    tag: parsePerfTag(entry.perf_tag || headerPerfTag(entry)),
  }
}

function isSuccess(status) {
  return status >= 200 && status < 400
}

function serverRow(entry) {
  const stats = summarize(entry.values)
  return {
    name: entry.name,
    step: entry.step,
    count: stats.count,
    requests: entry.requests,
    p50: stats.p50,
    p95: stats.p95,
    max: stats.max,
    slow: countAbove(entry.values, SAMPLE_RULES.slowCallMs),
    statusCounts: Object.fromEntries([...entry.statuses.entries()].sort()),
  }
}

export function createAccessLogAggregator() {
  const byStep = new Map()
  const counters = { accessLines: 0, measured: 0, unmeasured: 0, untagged: 0, malformed: 0 }

  function addLine(line) {
    const parsed = parseAccessLine(line)
    if (!parsed) return
    if (parsed.malformed) {
      counters.malformed += 1
      return
    }
    counters.accessLines += 1
    if (!parsed.tag) {
      counters.untagged += 1
      return
    }
    if (!parsed.tag.measured) {
      counters.unmeasured += 1
      return
    }
    counters.measured += 1
    const key = `${parsed.tag.name}\u0000${parsed.tag.step}`
    if (!byStep.has(key)) byStep.set(key, { name: parsed.tag.name, step: parsed.tag.step, values: [], requests: 0, statuses: new Map() })
    const entry = byStep.get(key)
    entry.requests += 1
    entry.statuses.set(String(parsed.status), (entry.statuses.get(String(parsed.status)) ?? 0) + 1)
    if (isSuccess(parsed.status)) entry.values.push(parsed.durationMs)
  }

  function result() {
    const merged = new Map()
    for (const entry of byStep.values()) {
      if (!merged.has(entry.name)) merged.set(entry.name, { name: entry.name, step: 'all', values: [], requests: 0, statuses: new Map() })
      const target = merged.get(entry.name)
      for (const value of entry.values) target.values.push(value)
      target.requests += entry.requests
      for (const [status, count] of entry.statuses) target.statuses.set(status, (target.statuses.get(status) ?? 0) + count)
    }
    const byName = (left, right) => left.name.localeCompare(right.name) || String(left.step).localeCompare(String(right.step), undefined, { numeric: true })
    return {
      serverTags: [...byStep.values()].map(serverRow).sort(byName),
      serverOverallTags: [...merged.values()].map(serverRow).sort(byName),
      counters,
    }
  }

  return { addLine, result }
}

export async function aggregateAccessLogFile(path) {
  if (!existsSync(path)) return null
  const aggregator = createAccessLogAggregator()
  const { truncated } = await forEachLine(path, aggregator.addLine)
  const result = aggregator.result()
  if (truncated) result.counters.truncated = truncated
  if (!result.counters.measured) return { ...result, available: false }
  return { ...result, available: true }
}
