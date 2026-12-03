import { existsSync } from 'node:fs'
import { summarize, countAbove, SAMPLE_RULES } from './stats.mjs'
import { forEachLine } from './lines.mjs'

const UNMEASURED_STEPS = new Set(['warmup', 'none', 'setup', 'teardown'])

export function parseCsvLine(line) {
  const fields = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (quoted) {
      if (character === '"' && line[index + 1] === '"') {
        current += '"'
        index += 1
      } else if (character === '"') {
        quoted = false
      } else {
        current += character
      }
    } else if (character === '"') {
      quoted = true
    } else if (character === ',') {
      fields.push(current)
      current = ''
    } else {
      current += character
    }
  }
  fields.push(current)
  return fields
}

export function parseExtraTags(value) {
  const tags = {}
  if (!value) return tags
  for (const pair of value.split('&')) {
    const separator = pair.indexOf('=')
    if (separator <= 0) continue
    tags[decodeURIComponent(pair.slice(0, separator))] = decodeURIComponent(pair.slice(separator + 1))
  }
  return tags
}

export function rowFromFields(header, fields) {
  if (fields.length !== header.length) return null
  const record = {}
  header.forEach((column, index) => {
    record[column] = fields[index] ?? ''
  })
  if (record.metric_value === '' || record.timestamp === '') return null
  const value = Number(record.metric_value)
  const timestamp = Number(record.timestamp)
  if (!Number.isFinite(value) || !Number.isFinite(timestamp) || !record.metric_name) return null
  const tags = {}
  for (const [column, cell] of Object.entries(record)) {
    if (['metric_name', 'timestamp', 'metric_value', 'extra_tags', 'metadata'].includes(column)) continue
    if (cell !== '') tags[column] = cell
  }
  if (tags.group && tags.group.startsWith('::')) delete tags.group
  try {
    Object.assign(tags, parseExtraTags(record.extra_tags))
  } catch {
    return null
  }
  return { metric: record.metric_name, timestamp, value, tags }
}

export function isMeasured(tags) {
  if (tags.measured === '0' || tags.measured === 'false') return false
  if (tags.step && UNMEASURED_STEPS.has(tags.step)) return false
  if (tags.phase === 'warmup' || tags.stage === 'warmup') return false
  return true
}

export function classifyResponse(tags) {
  const status = tags.status
  if (status === '409') return 'conflict'
  if (tags.expected_response !== undefined) return tags.expected_response === 'true' ? 'ok' : 'failed'
  if (status !== undefined) {
    const code = Number(status)
    return code >= 200 && code < 400 ? 'ok' : 'failed'
  }
  return 'unknown'
}

function bucket(map, key, create) {
  if (!map.has(key)) map.set(key, create())
  return map.get(key)
}

function increment(map, key, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount)
}

function sortedCounts(map) {
  return Object.fromEntries([...map.entries()].sort(([left], [right]) => left.localeCompare(right)))
}

export function createAggregator({ timeoutMs = SAMPLE_RULES.defaultTimeoutMs, tailWindowSeconds = 120 } = {}) {
  const durations = new Map()
  const failures = new Map()
  const conflicts = new Map()
  const journeys = new Map()
  const vitals = new Map()
  const steps = new Map()
  const seconds = new Map()
  const vusSamples = []
  const counters = { dropped: 0, checksPassed: 0, checksTotal: 0, excludedRows: 0, malformedRows: 0, rampRows: 0 }
  const censorAboveMs = timeoutMs * (1 - SAMPLE_RULES.censorFraction)

  function stepState(step) {
    return bucket(steps, step, () => ({
      step, firstTs: Infinity, lastTs: -Infinity, holdFirstTs: Infinity, holdLastTs: -Infinity,
      requests: 0, holdRequests: 0, failed: 0, classifiedFailed: 0, classified: 0, conflicts: 0, statuses: new Map(),
      readHold: [], readRamp: [], hasStage: false,
    }))
  }

  function recordTail(row) {
    const outcome = classifyResponse(row.tags)
    const second = bucket(seconds, Math.floor(row.timestamp), () => ({ requests: 0, failed: 0, statuses: new Map() }))
    second.requests += 1
    if (outcome === 'failed') {
      second.failed += 1
      increment(second.statuses, row.tags.status ?? 'unknown')
    }
  }

  function addRequest(row, step) {
    const tags = row.tags
    const name = tags.name ?? tags.url ?? 'unnamed'
    const outcome = classifyResponse(tags)
    const ramp = tags.stage === 'ramp'
    const state = stepState(step)
    state.firstTs = Math.min(state.firstTs, row.timestamp)
    state.lastTs = Math.max(state.lastTs, row.timestamp)
    state.requests += 1
    if (tags.stage !== undefined) state.hasStage = true
    if (!ramp) {
      state.holdRequests += 1
      state.holdFirstTs = Math.min(state.holdFirstTs, row.timestamp)
      state.holdLastTs = Math.max(state.holdLastTs, row.timestamp)
    } else {
      counters.rampRows += 1
    }
    if (outcome !== 'unknown') state.classified += 1
    if (outcome === 'failed') state.classifiedFailed += 1
    if (outcome === 'conflict') state.conflicts += 1
    if (outcome === 'failed' || outcome === 'conflict') increment(state.statuses, tags.status ?? 'unknown')
    if (outcome === 'ok' || outcome === 'unknown') {
      if (tags.group === 'read') (ramp ? state.readRamp : state.readHold).push(row.value)
    }
    const entry = bucket(durations, `${name}\u0000${step}\u0000${ramp ? 'ramp' : 'hold'}`, () => ({
      name, group: tags.group ?? '', step, ramp, values: [], failedValues: [], requests: 0, failed: 0, conflicts: 0, classified: 0, censored: 0, statuses: new Map(),
    }))
    entry.requests += 1
    if (outcome !== 'unknown') entry.classified += 1
    if (row.value >= censorAboveMs) entry.censored += 1
    if (outcome === 'failed') {
      entry.failed += 1
      entry.failedValues.push(row.value)
      increment(entry.statuses, tags.status ?? 'unknown')
    } else if (outcome === 'conflict') {
      entry.conflicts += 1
      increment(entry.statuses, '409')
    } else {
      entry.values.push(row.value)
    }
  }

  function addFailure(row, step) {
    const name = row.tags.name ?? row.tags.url ?? 'unnamed'
    const entry = bucket(failures, `${name}\u0000${step}`, () => ({ failed: 0, total: 0 }))
    entry.total += 1
    entry.failed += row.value > 0 ? 1 : 0
    if (row.value > 0) stepState(step).failed += 1
  }

  function add(row) {
    if (!row) {
      counters.malformedRows += 1
      return
    }
    if (row.metric === 'vus') {
      vusSamples.push([row.timestamp, row.value])
      return
    }
    if (row.metric === 'dropped_iterations') {
      counters.dropped += row.value
      return
    }
    if (row.metric === 'http_req_duration') recordTail(row)
    if (!isMeasured(row.tags)) {
      counters.excludedRows += 1
      return
    }
    const step = row.tags.step ?? 'all'
    if (row.metric === 'http_req_duration') addRequest(row, step)
    else if (row.metric === 'http_req_failed') addFailure(row, step)
    else if (row.metric === 'om_conflicts') {
      const name = row.tags.name ?? 'unnamed'
      bucket(conflicts, `${name}\u0000${step}`, () => ({ count: 0 })).count += row.value
    } else if (row.metric === 'om_journey_duration') {
      bucket(journeys, row.tags.journey ?? 'unnamed', () => []).push(row.value)
    } else if (row.metric.startsWith('browser_web_vital_')) {
      bucket(vitals, row.metric.replace('browser_web_vital_', ''), () => []).push(row.value)
    } else if (row.metric === 'checks') {
      counters.checksTotal += 1
      counters.checksPassed += row.value > 0 ? 1 : 0
    }
  }

  function result() {
    return finalizeAggregation({ durations, failures, conflicts, journeys, vitals, steps, vusSamples, counters, seconds, tailWindowSeconds, timeoutMs })
  }

  return { add, result, counters }
}

function maxVusInWindow(vusSamples, firstTs, lastTs) {
  let maximum = 0
  let lastBefore = 0
  let lastBeforeTs = -Infinity
  for (const [timestamp, value] of vusSamples) {
    if (timestamp >= firstTs && timestamp <= lastTs && value > maximum) maximum = value
    if (timestamp < firstTs && timestamp > lastBeforeTs) {
      lastBefore = value
      lastBeforeTs = timestamp
    }
  }
  return maximum || lastBefore
}

function tailWindow(seconds, windowSeconds) {
  if (!seconds.size) return null
  let lastSecond = -Infinity
  for (const second of seconds.keys()) if (second > lastSecond) lastSecond = second
  const statuses = new Map()
  let requests = 0
  let failed = 0
  for (const [second, entry] of seconds) {
    if (second <= lastSecond - windowSeconds) continue
    requests += entry.requests
    failed += entry.failed
    for (const [status, count] of entry.statuses) increment(statuses, status, count)
  }
  return { windowSeconds, endedAt: new Date(lastSecond * 1000).toISOString(), requests, failed, errorRate: requests ? failed / requests : 0, statusCounts: sortedCounts(statuses) }
}

function tagRow(entry, step, failure, conflictMetric) {
  const fromMetric = entry.classified === 0 && failure
  const failed = fromMetric ? failure.failed : entry.failed
  const conflictCount = Math.max(entry.conflicts, conflictMetric ?? 0)
  return {
    name: entry.name,
    group: entry.group,
    step,
    ...summarize(entry.values),
    requests: entry.requests,
    failed,
    failedP50: summarize(entry.failedValues).p50,
    conflicts: conflictCount,
    slow: countAbove(entry.values, SAMPLE_RULES.slowCallMs),
    censored: entry.censored > 0,
    censoredCount: entry.censored,
    statusCounts: sortedCounts(entry.statuses),
    errorRate: entry.requests ? failed / entry.requests : 0,
    conflictRate: entry.requests ? conflictCount / entry.requests : 0,
  }
}

function mergeEntries(target, entry) {
  for (const value of entry.values) target.values.push(value)
  for (const value of entry.failedValues) target.failedValues.push(value)
  target.requests += entry.requests
  target.failed += entry.failed
  target.conflicts += entry.conflicts
  target.classified += entry.classified
  target.censored += entry.censored
  for (const [status, count] of entry.statuses) increment(target.statuses, status, count)
}

function finalizeAggregation({ durations, failures, conflicts, journeys, vitals, steps, vusSamples, counters, seconds, tailWindowSeconds, timeoutMs }) {
  const holdOnly = (state) => state.hasStage && state.holdRequests > 0
  const selected = [...durations.values()].filter((entry) => !entry.ramp || !holdOnly(steps.get(entry.step)))
  const perStep = new Map()
  for (const entry of selected) {
    const target = bucket(perStep, `${entry.name}\u0000${entry.step}`, () => ({ name: entry.name, group: entry.group, step: entry.step, values: [], failedValues: [], requests: 0, failed: 0, conflicts: 0, classified: 0, censored: 0, statuses: new Map() }))
    mergeEntries(target, entry)
  }
  const tagRows = [...perStep.entries()].map(([key, entry]) => tagRow(entry, entry.step, failures.get(key), conflicts.get(key)?.count))
  const overall = new Map()
  const overallFailures = new Map()
  const overallConflicts = new Map()
  for (const [key, entry] of perStep) {
    mergeEntries(bucket(overall, entry.name, () => ({ name: entry.name, group: entry.group, values: [], failedValues: [], requests: 0, failed: 0, conflicts: 0, classified: 0, censored: 0, statuses: new Map() })), entry)
    const failure = failures.get(key)
    if (failure) {
      const target = bucket(overallFailures, entry.name, () => ({ failed: 0, total: 0 }))
      target.failed += failure.failed
      target.total += failure.total
    }
    increment(overallConflicts, entry.name, conflicts.get(key)?.count ?? 0)
  }
  const overallTags = [...overall.values()]
    .map((entry) => tagRow(entry, 'all', overallFailures.get(entry.name), overallConflicts.get(entry.name)))
    .sort((left, right) => left.name.localeCompare(right.name))
  const stepRows = [...steps.values()].map((state) => {
    const holdSpan = state.holdLastTs > state.holdFirstTs ? state.holdLastTs - state.holdFirstTs : 0
    const span = state.lastTs > state.firstTs ? state.lastTs - state.firstTs : 0
    const usableSpan = holdSpan || span
    const usableRequests = holdSpan ? state.holdRequests : state.requests
    const failed = state.classified > 0 ? state.classifiedFailed : state.failed
    const readValues = holdOnly(state) ? state.readHold : [...state.readHold, ...state.readRamp]
    const readStats = summarize(readValues)
    return {
      step: state.step,
      vus: maxVusInWindow(vusSamples, state.firstTs, state.lastTs),
      startedAt: Number.isFinite(state.firstTs) ? new Date(state.firstTs * 1000).toISOString() : null,
      finishedAt: Number.isFinite(state.lastTs) ? new Date(state.lastTs * 1000).toISOString() : null,
      startTs: state.firstTs,
      endTs: state.lastTs,
      holdStartTs: holdSpan ? state.holdFirstTs : null,
      holdEndTs: holdSpan ? state.holdLastTs : null,
      latencyFrom: holdOnly(state) ? 'hold' : 'all',
      requests: state.requests,
      holdRequests: state.holdRequests,
      throughput: usableSpan > 0 ? usableRequests / usableSpan : null,
      failed,
      conflicts: state.conflicts,
      statusCounts: sortedCounts(state.statuses),
      errorRate: state.requests ? failed / state.requests : 0,
      readCount: readStats.count,
      readP50: readStats.p50,
      readP95: readStats.p95,
      readMax: readStats.max,
    }
  }).sort(compareSteps)
  const journeyRows = [...journeys.entries()].map(([journey, values]) => ({ journey, ...summarize(values) }))
  const vitalRows = [...vitals.entries()].map(([vital, values]) => ({ vital, ...summarize(values) }))
  return {
    tags: tagRows,
    overallTags,
    steps: stepRows,
    journeys: journeyRows,
    webVitals: vitalRows,
    counters,
    tail: tailWindow(seconds, tailWindowSeconds),
    timeoutMs,
  }
}

export function compareSteps(left, right) {
  const leftNumber = Number(left.step)
  const rightNumber = Number(right.step)
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber - rightNumber
  if (Number.isFinite(left.startTs) && Number.isFinite(right.startTs)) return left.startTs - right.startTs
  return String(left.step).localeCompare(String(right.step))
}

export async function aggregateCsvFile(path, options = {}) {
  if (!existsSync(path)) return null
  const aggregator = createAggregator(options)
  let header = null
  const { truncated } = await forEachLine(path, (line) => {
    if (!header) {
      header = parseCsvLine(line)
      return
    }
    aggregator.add(rowFromFields(header, parseCsvLine(line)))
  })
  const result = aggregator.result()
  if (truncated) result.counters.truncated = truncated
  return result
}

export function tagRowsFromSummary(summary) {
  const metrics = summary?.k6?.metrics ?? summary?.metrics ?? {}
  const rows = []
  for (const [metricName, metric] of Object.entries(metrics)) {
    const match = /^http_req_duration\{(.+)\}$/.exec(metricName)
    if (!match) continue
    const tags = Object.fromEntries(match[1].split(',').map((pair) => {
      const separator = pair.indexOf(':')
      return [pair.slice(0, separator).trim(), pair.slice(separator + 1).trim()]
    }))
    if (!tags.name) continue
    const values = metric.values ?? {}
    const failed = metrics[`http_req_failed{${match[1]}}`]?.values?.rate ?? null
    rows.push({
      name: tags.name,
      group: tags.group ?? '',
      step: tags.step ?? 'all',
      count: values.count ?? null,
      min: values.min ?? null,
      avg: values.avg ?? null,
      p50: values.med ?? values['p(50)'] ?? null,
      p95: values['p(95)'] ?? null,
      p99: values['p(99)'] ?? null,
      max: values.max ?? null,
      errorRate: failed,
      conflictRate: null,
    })
  }
  return rows
}
