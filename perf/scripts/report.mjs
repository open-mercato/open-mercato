#!/usr/bin/env node
import { existsSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { aggregateCsvFile, tagRowsFromSummary } from './lib/k6csv.mjs'
import { aggregateAccessLogFile } from './lib/access-log.mjs'
import { collectResources, resourceSampleCount, relabelResources } from './lib/prom.mjs'
import { detectSaturation, errorBudget, worstEndpoints, lowSampleSlowTags, isStepScenario, applyPlan, networkAssessment, NETWORK_RULES } from './lib/analysis.mjs'
import { checkComparability, compareTagRows, comparisonBasis, countChanges, indexCoverageState, NOISE_BAND } from './lib/guard.mjs'
import { SAMPLE_RULES, gatedQuantile } from './lib/stats.mjs'
import { readJsonFile, writeJsonFile, writeTextFile } from './lib/state.mjs'
import { CONFIG_DIR, RESULTS_DIR } from './lib/paths.mjs'
import {
  markdownTable, formatMs, formatMsUnit, formatPct, formatBytes, formatCounts,
  tagTableRows, tagTableHeaders, stepTableRows, STEP_TABLE_HEADERS,
  resourceTableRows, RESOURCE_TABLE_HEADERS, statementRows, STATEMENT_TABLE_HEADERS,
} from './lib/markdown.mjs'

export { networkAssessment }

const LIMITATIONS = [
  'Protocol VUs do not hold SSE connections (core k6 has no EventSource); only browser VUs do, so SSE fan-out is under-represented.',
  'App runtime metrics (pool, event loop, heap) are exported by the OTLP metric reader every 60 s (the telemetry package builds the reader without an interval), so short spikes are averaged. The pool gauges are point samples at export time and can read 0 while the pool is saturated in between; use `DB pool wait p95`, `Postgres backends` and app `timeout exceeded when trying to connect` errors for pool saturation.',
  'Seeded records have no action_logs history; the changelog tab is sparse for them.',
]

const STEP_WINDOW_TRIM_SECONDS = 60

export function buildWindows(run, steps) {
  const windows = []
  const startSec = Date.parse(run.startedAt) / 1000
  const endSec = Date.parse(run.finishedAt ?? new Date().toISOString()) / 1000
  if (Number.isFinite(startSec) && Number.isFinite(endSec)) windows.push({ name: 'run', from: startSec, to: endSec })
  for (const step of steps) {
    if (step.step === 'all') continue
    const from = Number.isFinite(step.holdStartTs) ? step.holdStartTs : step.startTs
    const to = Number.isFinite(step.holdEndTs) ? step.holdEndTs : step.endTs
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue
    const trimmed = to - from > 2 * STEP_WINDOW_TRIM_SECONDS
    windows.push({ name: `step ${step.step}`, from: trimmed ? from + STEP_WINDOW_TRIM_SECONDS : from, to, trimmedSeconds: trimmed ? STEP_WINDOW_TRIM_SECONDS : 0 })
  }
  return windows
}

export function clientTimeoutMs(run) {
  for (const value of [run?.httpTimeoutMs, run?.clientTimeoutMs, run?.params?.httpTimeoutMs]) {
    if (typeof value === 'number' && value > 0) return value
  }
  for (const value of [run?.params?.httpTimeout, run?.k6Env?.HTTP_TIMEOUT]) {
    const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(String(value ?? '').trim())
    if (match) return Number(match[1]) * { ms: 1, s: 1000, m: 60000 }[match[2]]
  }
  return SAMPLE_RULES.defaultTimeoutMs
}

export function findPreviousComparable(run, resultsDir = RESULTS_DIR) {
  if (!existsSync(resultsDir)) return null
  const candidates = readdirSync(resultsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== run.runId)
    .map((entry) => join(resultsDir, entry.name))
    .filter((dir) => existsSync(join(dir, 'run.json')) && existsSync(join(dir, 'report.json')))
    .map((dir) => ({ dir, run: readJsonFile(join(dir, 'run.json')) }))
    .filter((candidate) => candidate.run.startedAt < run.startedAt && checkComparability(candidate.run, run).comparable)
    .sort((left, right) => right.run.startedAt.localeCompare(left.run.startedAt))
  if (!candidates.length) return null
  const previous = candidates[0]
  return { runId: previous.run.runId, run: previous.run, report: readJsonFile(join(previous.dir, 'report.json')) }
}

function indexCoverageCell(run) {
  const state = indexCoverageState(run)
  if (state === 'not recorded') return 'not recorded (run predates the coverage check; the index state of this dataset is unknown)'
  if (state === 'ok') return `ok (${(run.indexCoverage.rows ?? []).length} entities checked)`
  const failing = (run.indexCoverage.rows ?? []).filter((row) => row.matches === false)
  return `**FAIL**: ${failing.map((row) => `${row.entityId} records ${row.records}, indexed ${row.indexed}, token entities ${row.tokenEntities}${row.needsTokens ? ' (needs tokens)' : ''}`).join('; ') || 'no failing row recorded'}`
}

function gitShaCell(run) {
  if (!run.gitSha) return null
  if (run.gitShaSource === 'image-label') return `${run.gitSha} (from the image label)`
  return `${run.gitSha} (**from the checkout, not from the image**: it does not prove which build was measured)`
}

function environmentSection(run) {
  const rows = [
    ['Run', run.runId],
    ['Scenario / profile', `${run.scenario} / ${run.profile ?? '–'}`],
    ['Tier / dataset', `${run.tier} (anchor ${run.datasetAnchor ?? '–'}, age ${run.datasetAgeDays ?? '–'} d, snapshot ${run.snapshotId ?? '–'})`],
    ['Snapshot restored at', run.restoredAt ?? 'not recorded'],
    ['Index coverage of the restored dataset', indexCoverageCell(run)],
    ['Git SHA (application build)', gitShaCell(run)],
    ['Harness SHA', run.harnessSha ?? 'not recorded'],
    ['Image', run.imageDigest],
    ['Migration head', run.migrationHead?.hash ? `${run.migrationHead.hash} (latest ${run.migrationHead.latest})` : run.migrationHead],
    ['Env hash', run.envHash],
    ['Notable overrides', Object.entries(run.envNotable ?? {}).map(([key, value]) => `${key}=${value}`).join(', ')],
    ['Workload', `${run.params?.workload ?? '–'} (workload hash ${run.params?.workloadHash ?? 'not recorded'}, catalog hash ${run.params?.catalogHash ?? 'not recorded'})`],
    ['Hardware', `${run.hardwareProfile} ${Object.entries(run.hardware ?? {}).map(([key, value]) => `${key}=${value}`).join(' ')}`],
    ['Generator', `${run.generatorLocation}, RTT p50 ${run.rtt?.p50 ?? '–'} ms / p95 ${run.rtt?.p95 ?? '–'} ms before the run${run.rttAfter ? `, p50 ${run.rttAfter.p50} ms / p95 ${run.rttAfter.p95} ms after` : ''}`],
    ['k6', run.k6Version],
    ['Window', `${run.startedAt} → ${run.finishedAt ?? '–'}`],
    ['Modules', `${(run.modules ?? []).length} static (${(run.conditionalModules ?? []).length} env-gated not counted)`],
  ]
  return `## 1. Environment\n\n${markdownTable(['Item', 'Value'], rows)}`
}

function tailText(tail) {
  if (!tail) return 'the run-wide error rate could not be computed (no k6 CSV)'
  return `run-wide over the last ${tail.windowSeconds} s of the run: ${tail.requests} requests, ${formatPct(tail.errorRate)} errors${tail.failed ? ` (statuses ${formatCounts(tail.statusCounts)})` : ''}`
}

export function abortLines(run, tail) {
  const code = run.k6ExitCode
  if (!code) return []
  if (code === 99) return [`> k6 exited with code 99: a k6 threshold failed (thresholds are cumulative over the whole test, warm-up included). For reference, ${tailText(tail)}.`]
  if (code === 105) {
    const abort = run.safetyAbort
    const detail = abort
      ? `rule \`${abort.rule}\` at ${abort.at ?? '–'}: ${formatPct(abort.errorRate) ?? '–'} errors over ${abort.requests ?? '–'} requests in ${abort.windowSeconds ?? '–'} s (statuses ${formatCounts(abort.statusCounts) ?? 'none recorded'})`
      : 'run.json has no `safetyAbort` record'
    return [`> k6 exited with code 105: stopped by the orchestrator watchdog, ${detail}. From the k6 CSV, ${tailText(tail)}.`]
  }
  if (code === 108) {
    return [`> k6 exited with code 108: aborted from inside one VU: that VU's own error window tripped; this is not a run-wide error rate. Measured ${tailText(tail)}.`]
  }
  return [`> k6 exited with code ${code}. For reference, ${tailText(tail)}.`]
}

function comparisonLines(comparison) {
  if (!comparison) return ['- Previous comparable run: none (runs with another snapshot or a non-zero k6 exit code are not used)']
  const { counts, basis } = comparison
  const lines = [`- Previous comparable run: \`${comparison.runId}\`. On ${basis.label}: ${counts.slower} of ${counts.compared} tags are more than ${NOISE_BAND * 100}% slower and ${counts.faster} more than ${NOISE_BAND * 100}% faster. Repeats of the same build differ by this much on fast tags when the network path changes, so a count is not a regression finding by itself; read \`perf/bin/perf compare\` and its header first.`]
  for (const flag of comparison.flags) lines.push(`  - flag: ${flag.message}`)
  return lines
}

function summarySection(model) {
  const { saturation, worst, budget, comparison, run } = model
  const lines = ['## 2. Summary', '']
  if (run.localValidation) lines.push('> **local-validation** run: a check of the test harness on one laptop (k6, app and monitoring on the same machine). **This is not a performance result for this tier** and does not replace the VPS run; the latencies are distorted by the shared laptop.', '')
  const abort = abortLines(run, model.tail)
  if (abort.length) lines.push(...abort, '')
  if (indexCoverageState(run) === 'FAIL') lines.push('> **Index coverage check failed** for the restored dataset (section 1). List and search latencies of this run are not those of a normally indexed tenant.', '')
  if (model.counters?.truncated) lines.push(`> The k6 CSV is truncated (${model.counters.truncated}): this report covers only the rows read before the cut.`, '')
  if (model.counters?.malformedRows) lines.push(`> ${model.counters.malformedRows} malformed CSV rows were skipped (wrong field count or a non-numeric value).`, '')
  if (model.saturationEvaluated === false) lines.push('- Saturation point: not evaluated for this scenario')
  else lines.push(`- Saturation point: ${saturation ? `step ${saturation.step} (${saturation.vusKind ?? 'observed max'} ${saturation.vus} VUs): ${saturation.reasons.join('; ')}` : 'not reached in this run'}`)
  lines.push(`- Worst endpoints by p95 (tags with n ≥ ${SAMPLE_RULES.p95MinSamples} only): ${worst.length ? worst.map((row) => `\`${row.name}\` ${formatMsUnit(row.p95)}`).join(', ') : '–'}`)
  const lowSample = model.lowSampleSlow ?? []
  if (lowSample.length) lines.push(`- Slow calls on tags with too few samples for a percentile: ${lowSample.slice(0, 5).map((row) => `\`${row.name}\` ${row.slow ?? 0} of ${row.count} above ${SAMPLE_RULES.slowCallMs / 1000} s (max ${formatMsUnit(row.max)}${row.censored ? ', censored at the client timeout' : ''})`).join(', ')}`)
  lines.push(`- Error budget: ${budget.requests} requests, ${formatPct(budget.errorRate)} errors, ${formatPct(budget.conflictRate)} optimistic-lock conflicts (409). Latency statistics use successful responses only.`)
  const network = networkAssessment(run)
  if (model.server?.available) {
    lines.push(`- Server-side durations per request are available from the proxy access log (${model.server.counters.measured} measured requests). Compare rounds on the "Server p50 / p95" columns of section 3; they do not contain the generator network.`)
  } else {
    lines.push('- No server-side per-request number exists for this run (no tagged access-log lines in `raw/logs/tls.log`). The proxy latency histogram in section 5 covers all traffic and is capped at 10 s; it is a resource row, not a figure to compare rounds on.')
  }
  if (network.remote) lines.push(`- Generator is remote (RTT p50 ${run.rtt.p50} ms): every k6 latency includes the network path. ${model.server?.available ? 'Use the server-side columns for comparisons.' : 'Compare k6 numbers only with runs of the same RTT p50, or subtract the RTT p50 (the compare tool does both).'}`)
  if (network.noisy) lines.push(`- **Network was noisy:** ${network.reasons.join('; ')}. Treat k6 latencies of this run as unreliable${model.server?.available ? '; the server-side columns are not affected' : ' and re-run'}.`)
  lines.push(...comparisonLines(comparison))
  return `${lines.join('\n')}\n`
}

function stepTable(steps) {
  const planned = steps.some((step) => step.targetVus !== null && step.targetVus !== undefined)
  const rows = stepTableRows(steps)
  if (planned) return markdownTable(STEP_TABLE_HEADERS, rows)
  const headers = STEP_TABLE_HEADERS.filter((_, index) => index !== 1)
  headers[1] = 'VUs: observed max (window overlaps the next ramp in runs before 2026-12-03)'
  return markdownTable(headers, rows.map((row) => row.filter((_, index) => index !== 1)))
}

function latencySection(model) {
  const readP95Ms = model.reference?.readP95Ms
  const timeoutMs = model.timeoutMs ?? SAMPLE_RULES.defaultTimeoutMs
  const server = Boolean(model.server?.available)
  const headers = tagTableHeaders({ server })
  const intro = [
    `Reference lines (non-failing): read p95 < ${readP95Ms ?? 500} ms, errors < ${formatPct(model.reference?.errorRate ?? 0.01)}. Warmup excluded. Source: ${model.source}.`,
    `Rules: p50/p95/p99/max are over successful responses only (2xx/3xx); failed responses and 409 conflicts are counted separately (Notes, Errors, Conflicts). p95 is printed for n ≥ ${SAMPLE_RULES.p95MinSamples}, p99 for n ≥ ${SAMPLE_RULES.p99MinSamples}; below that read max and n. "Slow" counts successful calls above ${SAMPLE_RULES.slowCallMs / 1000} s. A tag is "censored" when a sample is within ${SAMPLE_RULES.censorFraction * 100}% of the client timeout (${formatMsUnit(timeoutMs)}): its real duration is unknown and longer.`,
  ]
  if (server) intro.push('Server columns: request received until the response was written, from the proxy access log, measured requests with status 2xx/3xx only.')
  if (model.steps.some((step) => step.latencyFrom === 'hold')) intro.push('Per-step latency uses hold-stage requests only; ramp requests are counted in Requests and Errors.')
  const parts = [`## 3. Latency per tag\n\n${intro.join('\n\n')}\n`]
  parts.push(`### Load steps\n\n${stepTable(model.steps)}`)
  parts.push(`### All measured steps\n\n${markdownTable(headers, tagTableRows(model.overallTags, { readP95Ms, serverRows: server ? model.server.serverOverallTags : null }))}`)
  const multiStep = new Set(model.tags.map((row) => row.step)).size > 1
  if (multiStep) parts.push(`### By step\n\n${markdownTable(headers, tagTableRows(model.tags, { readP95Ms, serverRows: server ? model.server.serverTags : null }))}`)
  return parts.join('\n')
}

function journeySection(model) {
  const journeyRows = model.journeys.map((row) => [row.journey, row.count, formatMs(row.p50), formatMs(gatedQuantile(row, 'p95')), formatMs(row.max)])
  const vital = (row, value) => (value === null || value === undefined ? null : row.vital === 'cls' ? value.toFixed(3) : formatMs(value))
  const vitalRows = model.webVitals.map((row) => [row.vital, row.count, vital(row, row.p50), vital(row, gatedQuantile(row, 'p95')), vital(row, row.max)])
  return `## 4. Journeys and Web Vitals\n\np95 is printed for n ≥ ${SAMPLE_RULES.p95MinSamples} only.\n\n${markdownTable(['Journey', 'Count', 'p50 ms', 'p95 ms', 'Max ms'], journeyRows)}\nReference: LCP < ${model.reference?.lcpMs ?? 2500} ms, INP < ${model.reference?.inpMs ?? 200} ms, CLS < ${model.reference?.cls ?? 0.1}.\n\n${markdownTable(['Vital', 'Count', 'p50', 'p95', 'Max'], vitalRows)}`
}

function resourcesSection(model) {
  if (!model.resources?.available) {
    return `## 5. Resources\n\n_Prometheus was not reachable (${(model.resources?.errors ?? []).slice(0, 3).join('; ') || 'no data'})._\n`
  }
  const notes = []
  if (model.resources.keptFromPreviousReport) notes.push(`**These rows were kept from the earlier \`report.json\`**: ${model.resources.keptFromPreviousReport}. They were not re-queried.`)
  notes.push('Step windows start 60 s after the first hold request of the step, because every rate looks back one minute. "Proxy latency histogram p95" is an average of per-minute histogram estimates over all traffic (warm-up, calibration and control calls included) with a 10 s top bucket; it is not a latency of the measured requests.')
  const errors = model.resources.errors?.length ? `\nMissing series: ${model.resources.errors.join('; ')}\n` : ''
  return `## 5. Resources by window\n\n${notes.join('\n\n')}\n\n${markdownTable(RESOURCE_TABLE_HEADERS, resourceTableRows(model.resources))}${errors}`
}

export function statementsWindowText(run) {
  if (run.statementsWindow === 'measured') return `Statements window: measured requests only (\`pg_stat_statements\` reset at ${run.statementsResetAt ?? 'the first measured request'}).`
  return `Statements window: the whole run${run.statementsResetAt ? ` from ${run.statementsResetAt}` : ''}; it **includes warm-up**, setup logins and background jobs, so a statement listed here may never have run for a measured request.`
}

function databaseSection(model) {
  const pg = model.pg
  if (!pg) return '## 6. Database\n\n_No pg snapshot captured._\n'
  const stats = pg.database?.stats ?? {}
  const parts = ['## 6. Database', '']
  parts.push(`- ${statementsWindowText(model.run)}`)
  parts.push(`- Cache hit ratio: ${formatPct(stats.cache_hit_ratio)}; temp files: ${pg.tempFiles?.count ?? 0} (${formatBytes(pg.tempFiles?.bytes ?? 0)}); deadlocks: ${pg.deadlocks ?? 0}; lock waits logged: ${pg.lockWaitCount ?? 0}; slow statements (> 500 ms) logged: ${pg.slowStatementCount ?? 0}`)
  parts.push(`- Connections at capture: ${(pg.database?.connections ?? []).map((row) => `${row.state}=${row.count}`).join(', ') || '–'} (max_connections ${pg.database?.settings?.max_connections ?? '–'})`, '')
  parts.push(`### Top statements by total time\n\n${markdownTable(STATEMENT_TABLE_HEADERS, statementRows(pg.topByTotal ?? []).slice(0, 10))}`)
  parts.push(`### Top statements by mean time (calls >= 5)\n\n${markdownTable(STATEMENT_TABLE_HEADERS, statementRows(pg.topByMean ?? []).slice(0, 10))}`)
  const plans = (pg.autoExplain ?? []).slice(0, 3).map((entry) => `<details><summary>auto_explain (the plan that ran) ${formatMsUnit(entry.durationMs)} at ${entry.at}</summary>\n\n\`\`\`\n${entry.plan}\n\`\`\`\n</details>`)
  const generic = (pg.genericPlans ?? []).filter((entry) => entry.ok).slice(0, 3).map((entry) => `<details><summary>generic plan (not the plan the app ran) for queryid ${entry.queryid}</summary>\n\n\`\`\`\n${entry.plan}\n\`\`\`\n</details>`)
  parts.push(`### Plans\n\n${[...plans, ...generic].join('\n\n') || '_No plans captured._'}\n`)
  const locks = (pg.lockWaits ?? []).slice(0, 5).map((entry) => [entry.at, formatMs(entry.waitedMs), entry.message])
  parts.push(`### Lock waits\n\n${markdownTable(['At', 'Waited ms', 'Message'], locks)}`)
  return parts.join('\n')
}

function findingsSection(model) {
  const candidates = model.worst.map((row, index) => `${index + 1}. \`${row.name}\` p95 ${formatMsUnit(row.p95)} over ${row.count} successful samples${row.slow ? `, ${row.slow} above ${SAMPLE_RULES.slowCallMs / 1000} s` : ''}. Evidence, code location (\`file:line\`), mechanism and P1/P2/P3 recommendation: _to be filled in the round analysis._`)
  return `## 7. Findings\n\nCandidates ranked by p95, tags with n ≥ ${SAMPLE_RULES.p95MinSamples} only (rank finally by latency share × traffic share during the round analysis):\n\n${candidates.join('\n') || '_None._'}\n`
}

function limitationsSection(model) {
  const items = [...LIMITATIONS]
  if (model.run.localValidation) items.unshift('local-validation: k6, the SUT and monitoring share one laptop; latency includes Docker Desktop virtualization and generator contention.')
  const network = networkAssessment(model.run)
  if (network.remote) items.push(`The generator reaches the SUT over the internet (RTT p50 ${model.run.rtt.p50} ms before the run): every k6 sample includes that path and its jitter. k6 numbers of two runs are comparable only when their RTT p50 agrees within max(3 ms, 10%).`)
  if (model.counters?.dropped) items.push(`k6 dropped ${model.counters.dropped} iterations: the generator could not keep up; affected steps are not valid.`)
  if (model.thresholdsChanged) items.push(`The thresholds in \`workload.json\` differ from those stored in the earlier \`report.json\` of this run (${model.thresholdsChanged}); this report uses the current ones.`)
  for (const flag of model.comparison?.flags ?? []) items.push(flag.message)
  return `## 8. Limitations of this run\n\n${items.map((item) => `- ${item}`).join('\n')}\n`
}

export function buildReportMarkdown(model) {
  return [
    `# Perf report: ${model.run.runId}${model.run.localValidation ? ' (local-validation)' : ''}\n`,
    environmentSection(model.run),
    summarySection(model),
    latencySection(model),
    journeySection(model),
    resourcesSection(model),
    databaseSection(model),
    findingsSection(model),
    limitationsSection(model),
  ].join('\n')
}

async function loadLatency(rawDir, options) {
  const csv = await aggregateCsvFile(join(rawDir, 'metrics.csv.gz'), options) ?? await aggregateCsvFile(join(rawDir, 'metrics.csv'), options)
  if (csv) return { ...csv, source: 'k6 CSV output' }
  const summaryPath = join(rawDir, 'summary.json')
  const summary = existsSync(summaryPath) ? readJsonFile(summaryPath) : null
  const tags = tagRowsFromSummary(summary)
  return { tags, overallTags: tags, steps: [], journeys: [], webVitals: [], counters: {}, tail: null, source: summary ? 'k6 summary.json submetrics (failed requests included, no sample counts)' : 'none' }
}

export function thresholdsUsed(workload, timeoutMs) {
  return {
    reference: workload.reference ?? null,
    saturation: workload.saturation ?? null,
    sampleRules: { ...SAMPLE_RULES, clientTimeoutMs: timeoutMs },
    network: NETWORK_RULES,
    comparisonNoiseBand: NOISE_BAND,
  }
}

export function chooseResources(fresh, existing, runWindowName = 'run') {
  const freshSamples = resourceSampleCount(fresh, runWindowName)
  if (freshSamples > 0) return fresh
  if (!existing || resourceSampleCount(existing, runWindowName) === 0) return fresh
  const reason = fresh?.available
    ? 'Prometheus returned no samples for the run window (the series are gone or this is another Prometheus)'
    : `Prometheus was not reachable (${(fresh?.errors ?? []).slice(0, 2).join('; ') || 'no data'})`
  return { ...relabelResources(existing), keptFromPreviousReport: existing.keptFromPreviousReport ?? reason }
}

function describeThresholdChange(previous, current) {
  if (!previous) return null
  const changed = ['reference', 'saturation'].filter((key) => JSON.stringify(previous[key] ?? null) !== JSON.stringify(current[key] ?? null))
  return changed.length ? changed.map((key) => `${key} was ${JSON.stringify(previous[key])}`).join('; ') : null
}

export async function generateReport(runDir, { promUrl, targetName, workload: workloadOverride } = {}) {
  const directory = resolve(runDir)
  const run = readJsonFile(join(directory, 'run.json'))
  if (targetName && run.targetName && run.targetName !== targetName) {
    throw new Error(`[perf] run ${run.runId} was recorded on target "${run.targetName}" but the current target is "${targetName}"; refusing to build its report from another target's Prometheus`)
  }
  const rawDir = join(directory, 'raw')
  const reportJsonPath = join(directory, 'report.json')
  const existing = existsSync(reportJsonPath) ? readJsonFile(reportJsonPath) : null
  const workload = workloadOverride ?? readJsonFile(join(CONFIG_DIR, 'workload.json'), {})
  const timeoutMs = clientTimeoutMs(run)
  const latency = await loadLatency(rawDir, { timeoutMs })
  if (latency.source === 'none' && (existing?.overallTags ?? []).length) {
    throw new Error(`[perf] ${rawDir} holds no k6 CSV or summary; refusing to overwrite the existing report of ${run.runId} with an empty one`)
  }
  const steps = applyPlan(latency.steps, run.plan)
  const server = await aggregateAccessLogFile(join(rawDir, 'logs', 'tls.log'))
  const pgPath = join(rawDir, 'pg-snapshot.json')
  const pg = existsSync(pgPath) ? readJsonFile(pgPath) : null
  const windows = buildWindows(run, steps)
  const queried = promUrl ? await collectResources(promUrl, windows).catch((error) => ({ available: false, errors: [error.message], metrics: [] })) : { available: false, errors: ['no PROM_QUERY_URL'], metrics: [] }
  const resources = chooseResources(queried, existing?.resources ?? null)
  const saturationEvaluated = isStepScenario(run, workload)
  const saturation = saturationEvaluated ? detectSaturation(steps, workload.saturation) : null
  const thresholds = thresholdsUsed(workload, timeoutMs)
  const previous = findPreviousComparable(run, join(directory, '..'))
  const comparison = previous
    ? (() => {
        const guard = checkComparability(previous.run, run)
        const context = { ...guard, serverA: previous.report.serverOverallTags ?? null, serverB: server?.available ? server.serverOverallTags : null }
        const rows = compareTagRows(previous.report.overallTags ?? [], latency.overallTags, context)
        const basis = comparisonBasis(context)
        return { runId: previous.runId, flags: guard.flags, rows, basis, counts: countChanges(rows, basis) }
      })()
    : null
  const model = {
    run,
    reference: workload.reference,
    source: latency.source,
    tags: latency.tags,
    overallTags: latency.overallTags,
    steps,
    journeys: latency.journeys,
    webVitals: latency.webVitals,
    counters: latency.counters,
    tail: latency.tail ?? null,
    timeoutMs,
    server,
    saturation,
    saturationEvaluated,
    worst: worstEndpoints(latency.overallTags),
    lowSampleSlow: lowSampleSlowTags(latency.overallTags),
    budget: errorBudget(latency.overallTags),
    resources,
    pg,
    comparison,
    thresholdsChanged: describeThresholdChange(existing?.thresholds, thresholds),
  }
  const reportJson = {
    runId: run.runId,
    scenario: run.scenario,
    profile: run.profile,
    tier: run.tier,
    source: latency.source,
    thresholds,
    steps,
    tags: latency.tags,
    overallTags: latency.overallTags,
    serverTags: server?.available ? server.serverTags : null,
    serverOverallTags: server?.available ? server.serverOverallTags : null,
    serverCounters: server?.counters ?? null,
    journeys: latency.journeys,
    webVitals: latency.webVitals,
    counters: latency.counters,
    tail: latency.tail ?? null,
    saturationEvaluated,
    saturation,
    budget: model.budget,
    comparison: comparison ? { runId: comparison.runId, basis: comparison.basis.id, counts: comparison.counts, flags: comparison.flags } : null,
    resources,
    database: pg ? { statementsWindow: run.statementsWindow ?? 'run', stats: pg.database?.stats ?? null, topByTotal: (pg.topByTotal ?? []).slice(0, 10).map(({ query, ...rest }) => ({ ...rest, query: String(query).slice(0, 300) })), lockWaitCount: pg.lockWaitCount, slowStatementCount: pg.slowStatementCount, deadlocks: pg.deadlocks } : null,
  }
  writeJsonFile(reportJsonPath, reportJson)
  writeTextFile(join(directory, 'report.md'), buildReportMarkdown(model))
  return { reportPath: join(directory, 'report.md'), saturation, worst: model.worst.map((row) => row.name) }
}

async function main() {
  const [runDir] = process.argv.slice(2)
  if (!runDir) {
    process.stderr.write('Usage: node perf/scripts/report.mjs <run-dir> [--prom <url>] [--target-name <name>]\n')
    process.exit(2)
  }
  const promIndex = process.argv.indexOf('--prom')
  const promUrl = promIndex >= 0 ? process.argv[promIndex + 1] : process.env.PROM_QUERY_URL ?? 'http://127.0.0.1:9090'
  const targetIndex = process.argv.indexOf('--target-name')
  const result = await generateReport(runDir, { promUrl, targetName: targetIndex >= 0 ? process.argv[targetIndex + 1] : undefined })
  process.stdout.write(`report written: ${result.reportPath} (${basename(runDir)})\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`)
    process.exit(1)
  })
}
