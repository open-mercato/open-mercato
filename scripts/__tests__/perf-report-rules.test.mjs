import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { summarize, gatedQuantile, runRtt } from '../../perf/scripts/lib/stats.mjs'
import { aggregateCsvFile, isMeasured, rowFromFields, parseCsvLine, tagRowsFromSummary, classifyResponse } from '../../perf/scripts/lib/k6csv.mjs'
import { aggregateAccessLogFile, parseAccessLine, parsePerfTag } from '../../perf/scripts/lib/access-log.mjs'
import { detectSaturation, worstEndpoints, errorBudget, lowSampleSlowTags, networkAssessment, applyPlan, isStepScenario } from '../../perf/scripts/lib/analysis.mjs'
import { checkComparability, compareTagRows, comparisonBasis, countChanges } from '../../perf/scripts/lib/guard.mjs'
import { formatUnit, formatMsUnit, stepTableRows, tagTableRows, tagTableHeaders } from '../../perf/scripts/lib/markdown.mjs'
import { RESOURCE_QUERIES, resourceSampleCount } from '../../perf/scripts/lib/prom.mjs'
import { abortLines, buildWindows, chooseResources, clientTimeoutMs, findPreviousComparable, generateReport, statementsWindowText } from '../../perf/scripts/report.mjs'
import { buildComparisonMarkdown, compareRunDirs } from '../../perf/scripts/compare.mjs'

const HEADER = 'metric_name,timestamp,metric_value,check,error,error_code,expected_response,group,method,name,proto,scenario,service,status,subproto,tls_version,url,extra_tags,metadata'
const WORKLOAD = { reference: { readP95Ms: 500, errorRate: 0.01 }, saturation: { p95Factor: 2, maxErrorRate: 0.01, minThroughputGrowthRatio: 0.8 }, profiles: { step: { kind: 'steps' } } }

function row({ metric = 'http_req_duration', ts, value, name = 'people.list:list', group = 'read', extra = 'step=1&stage=hold&measured=1', status = 200, expected = true }) {
  return `${metric},${ts},${value},,,,${expected},${group},GET,${name},HTTP/1.1,default,,${status},,tls1.3,https://tls:8443/api/x,${extra},`
}

function tempDir(prefix = 'perf-rules-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeCsv(lines, { gzip = true, dir = tempDir() } = {}) {
  const text = `${[HEADER, ...lines].join('\n')}\n`
  const file = path.join(dir, gzip ? 'metrics.csv.gz' : 'metrics.csv')
  fs.writeFileSync(file, gzip ? gzipSync(text) : text)
  return file
}

function baseRun(overrides = {}) {
  return {
    runId: 'a', scenario: 'baseline', tier: 'M', profile: 'baseline', hardwareProfile: 'vps', generatorLocation: 'gen', modules: ['customers'],
    migrationHead: { hash: 'h1' }, datasetAgeDays: 1, snapshotId: 'M-1', k6ExitCode: 0, gitSha: 'aaaa', gitShaSource: 'image-label',
    imageDigest: 'sha256:1111', envHash: 'e1', k6Version: 'k6 v1', params: { workload: 'perf-v1', samples: null, knee: null },
    rtt: { p50: 55.19, p95: 65.94, failures: 0 }, rttAfter: { p50: 53.01, p95: 56.11, failures: 0 },
    indexCoverage: { ok: true, rows: [] }, startedAt: '2026-12-03T04:00:00Z', finishedAt: '2026-12-03T04:30:00Z', targetName: 'vps-a',
    ...overrides,
  }
}

function accessLine({ ts = 1796288337.5, uri = '/api/customers/people?page=1', duration, status = 200, tag }) {
  return JSON.stringify({ level: 'info', ts, logger: 'http.log.access.log0', msg: 'handled request', request: { proto: 'HTTP/1.1', method: 'GET', host: 'localhost:8443', uri }, bytes_read: 0, duration, size: 11, status, perf_tag: tag })
}

test('item 1: provenance differences are flags, snapshot and exit code are mismatches', () => {
  const clean = checkComparability(baseRun(), baseRun({ runId: 'b' }))
  assert.equal(clean.comparable, true)
  assert.deepEqual(clean.flags, [])
  const different = checkComparability(baseRun(), baseRun({ gitSha: 'bbbb', imageDigest: 'sha256:2222', envHash: 'e2', k6Version: 'k6 v2', params: { workload: 'perf-v2', samples: 20, knee: 30 } }))
  assert.equal(different.comparable, true)
  const kinds = different.flags.map((flag) => flag.kind)
  for (const kind of ['git-sha', 'image-digest', 'env-hash', 'k6-version', 'params']) assert.ok(kinds.includes(kind), kind)
  assert.equal(kinds.filter((kind) => kind === 'params').length, 3)
  const snapshot = checkComparability(baseRun(), baseRun({ snapshotId: 'M-2' }))
  assert.equal(snapshot.comparable, false)
  assert.deepEqual(snapshot.mismatches.map((entry) => entry.key), ['snapshotId'])
  for (const pair of [[baseRun({ k6ExitCode: 108 }), baseRun()], [baseRun(), baseRun({ k6ExitCode: 99 })]]) {
    const aborted = checkComparability(...pair)
    assert.equal(aborted.comparable, false)
    assert.deepEqual(aborted.mismatches.map((entry) => entry.key), ['k6ExitCode'])
  }
  const checkout = checkComparability(baseRun({ gitShaSource: undefined }), baseRun())
  assert.equal(checkout.comparable, true)
  assert.deepEqual(checkout.flags.map((flag) => flag.kind), ['git-sha-source'])
  const coverage = checkComparability(baseRun({ indexCoverage: undefined }), baseRun())
  assert.deepEqual(coverage.flags.map((flag) => flag.kind), ['index-coverage'])
  const failed = checkComparability(baseRun({ indexCoverage: { ok: false, rows: [] } }), baseRun())
  assert.match(failed.flags[0].message, /index coverage check failed/)
})

test('item 1: the r1b-vs-r2 RTT shift is flagged, a 2 ms shift is not', () => {
  const shifted = checkComparability(baseRun(), baseRun({ rtt: { p50: 39.27, p95: 47.88 }, rttAfter: { p50: 34.81, p95: 37.74 } }))
  assert.equal(shifted.comparable, true)
  assert.deepEqual(shifted.flags.map((flag) => flag.kind), ['rtt-shift'])
  assert.match(shifted.flags[0].message, /54\.1 ms vs 37\.0 ms/)
  const steady = checkComparability(baseRun(), baseRun({ rtt: { p50: 56, p95: 66 }, rttAfter: { p50: 55, p95: 60 } }))
  assert.deepEqual(steady.flags, [])
  assert.equal(runRtt({}), null)
})

test('item 1: findPreviousComparable skips aborted runs and other snapshots', () => {
  const dir = tempDir()
  const write = (name, run) => {
    fs.mkdirSync(path.join(dir, name))
    fs.writeFileSync(path.join(dir, name, 'run.json'), JSON.stringify(run))
    fs.writeFileSync(path.join(dir, name, 'report.json'), JSON.stringify({ overallTags: [] }))
  }
  write('good', baseRun({ runId: 'good', startedAt: '2026-12-01T00:00:00Z' }))
  write('aborted', baseRun({ runId: 'aborted', startedAt: '2026-12-02T00:00:00Z', k6ExitCode: 108 }))
  write('other-snapshot', baseRun({ runId: 'other-snapshot', startedAt: '2026-12-02T12:00:00Z', snapshotId: 'M-0' }))
  assert.equal(findPreviousComparable(baseRun({ runId: 'now' }), dir).runId, 'good')
})

test('item 2: compare prints the header, adjusted columns and the noise note', () => {
  const runA = baseRun({ runId: 'r1b' })
  const runB = baseRun({ runId: 'r2', rtt: { p50: 39.27, p95: 47.88 }, rttAfter: { p50: 34.81, p95: 37.74 } })
  const reportA = { overallTags: [{ name: 'fast', p50: 113, p95: 170, count: 50 }, { name: 'few', p50: 100, p95: 51016, count: 4 }], steps: [], saturation: null, saturationEvaluated: false }
  const reportB = { overallTags: [{ name: 'fast', p50: 96, p95: 150, count: 50 }, { name: 'few', p50: 100, p95: 200, count: 4 }], steps: [], saturation: null, saturationEvaluated: false }
  const guard = checkComparability(runA, runB)
  const markdown = buildComparisonMarkdown({ runA, runB, reportA, reportB, guard, forced: false })
  for (const text of ['Build (gitSha)', 'Image', 'Env hash', 'Snapshot', 'k6 exit code', 'RTT p50 before → after', 'RTT p95 before → after', 'Index coverage', 'flag (rtt-shift)', 'adj p50 a', 'Δ adj p50', 'Noise note', 'not evaluated for this scenario']) {
    assert.ok(markdown.includes(text), text)
  }
  assert.match(markdown, /Columns to trust: `Δ p50` and `Δ adj p50` together/)
  assert.doesNotMatch(markdown, /tags regressed/)
  const fast = markdown.split('\n').find((line) => line.startsWith('| fast '))
  assert.match(fast, /\| 113 \| 96\.0 \| -15\.0% \| 58\.9 \| 59\.0 \| \+0\.1% \|/)
  const few = markdown.split('\n').find((line) => line.startsWith('| few '))
  assert.match(few, /n < 20: no p95/)
  assert.doesNotMatch(few, /51\.0 s/)
})

test('item 2: adjusted values clamp at 0, are – without RTT, and server columns win when both runs have them', () => {
  const tagsA = [{ name: 't', p50: 30, p95: 60, count: 50 }]
  const tagsB = [{ name: 't', p50: 80, p95: 90, count: 50 }]
  const clamped = compareTagRows(tagsA, tagsB, { rttA: { p50: 55 }, rttB: { p50: 37 } })[0]
  assert.equal(clamped.aAdjP50, 0)
  assert.equal(clamped.deltaAdjP50, null)
  const unknown = compareTagRows(tagsA, tagsB, {})[0]
  assert.equal(unknown.aAdjP50, null)
  assert.equal(comparisonBasis({}).id, 'raw')
  const server = { serverA: [{ name: 't', p50: 10, p95: 20, count: 50 }], serverB: [{ name: 't', p50: 10.5, p95: 21, count: 50 }], rttA: { p50: 55 }, rttB: { p50: 37 } }
  const rows = compareTagRows(tagsA, tagsB, server)
  const basis = comparisonBasis(server)
  assert.equal(basis.id, 'server')
  assert.deepEqual(countChanges(rows, basis), { slower: 0, faster: 0, compared: 1 })
  const runA = baseRun({ runId: 'a' })
  const runB = baseRun({ runId: 'b' })
  const markdown = buildComparisonMarkdown({ runA, runB, reportA: { overallTags: tagsA, serverOverallTags: server.serverA }, reportB: { overallTags: tagsB, serverOverallTags: server.serverB }, guard: checkComparability(runA, runB), forced: false })
  assert.match(markdown, /Column to trust: `Δ srv p50`/)
  assert.match(markdown, /srv p95 b/)
  const bracket = comparisonBasis({ rttA: { p50: 55 }, rttB: { p50: 37 } })
  const rawOnlyShift = compareTagRows([{ name: 't', p50: 113, count: 50 }], [{ name: 't', p50: 96, count: 50 }], { rttA: { p50: 54.1 }, rttB: { p50: 37 } })
  assert.deepEqual(countChanges(rawOnlyShift, bracket), { slower: 0, faster: 0, compared: 1 })
})

test('item 3: network assessment uses relative rules', () => {
  assert.equal(networkAssessment({ rtt: { p50: 55, p95: 60, failures: 0 }, rttAfter: { p50: 55, p95: 60, failures: 0 } }).noisy, false)
  const shifted = networkAssessment({ rtt: { p50: 55.8, p95: 62, failures: 0 }, rttAfter: { p50: 35.9, p95: 40, failures: 0 } })
  assert.equal(shifted.noisy, true)
  assert.match(shifted.reasons[0], /RTT p50 moved during the run/)
  assert.match(networkAssessment({ rtt: { p50: 20, p95: 41, failures: 0 } }).reasons[0], /more than 1\.5 × p50 \+ 10 ms/)
  assert.equal(networkAssessment({ rtt: { p50: 20, p95: 40, failures: 0 } }).noisy, false)
  assert.match(networkAssessment({ rtt: { p50: 20, p95: 22, failures: 0 }, rttAfter: { p50: 21, p95: 45, failures: 0 } }).reasons.join(), /doubled/)
  assert.match(networkAssessment({ rtt: { p50: 20, p95: 22, failures: 1 } }).reasons[0], /calibration failures/)
  assert.equal(networkAssessment({ rtt: { p50: 5.1, p95: 6 } }).remote, true)
  assert.equal(networkAssessment({ rtt: { p50: 4.9, p95: 6 } }).remote, false)
})

test('item 4: access-log lines are parsed per tag and step, measured only', async () => {
  assert.deepEqual(parsePerfTag('people.list:list|2|1'), { name: 'people.list:list', step: '2', measured: true })
  assert.deepEqual(parsePerfTag('odd|name|baseline|0'), { name: 'odd|name', step: 'baseline', measured: false })
  assert.equal(parsePerfTag(''), null)
  const contractLine = '{"level":"info","ts":1796288337.5028508,"logger":"http.log.access.log0","msg":"handled request","request":{"proto":"HTTP/1.1","method":"GET","host":"localhost:8443","uri":"/api/customers/people?page=1"},"bytes_read":0,"duration":0.001076375,"size":11,"status":200,"perf_tag":"people.list:list|2|1"}'
  const parsed = parseAccessLine(contractLine)
  assert.equal(parsed.status, 200)
  assert.ok(Math.abs(parsed.durationMs - 1.076375) < 1e-9)
  assert.equal(parseAccessLine('{"level":"info","logger":"tls.cache.maintenance","msg":"started"}'), null)
  const lines = ['{"level":"info","ts":1,"logger":"http.auto_https","msg":"enabling automatic HTTP->HTTPS redirects"}', 'not json at all']
  for (let index = 0; index < 30; index += 1) lines.push(accessLine({ duration: (100 + index) / 1000, tag: 'people.list:list|1|1' }))
  for (let index = 0; index < 4; index += 1) lines.push(accessLine({ duration: 0.4 + index, tag: 'people.list:list|2|1' }))
  lines.push(accessLine({ duration: 12, tag: 'people.list:list|2|1' }))
  lines.push(accessLine({ duration: 0.002, status: 502, tag: 'people.list:list|2|1' }))
  lines.push(accessLine({ duration: 9, tag: 'people.list:list|warmup|0' }))
  lines.push(accessLine({ duration: 0.001, tag: '', uri: '/api/healthz' }))
  lines.push('{"logger":"http.log.access.log0","duration":"x"')
  const dir = tempDir()
  const file = path.join(dir, 'tls.log')
  fs.writeFileSync(file, `${lines.join('\n')}\n`)
  const result = await aggregateAccessLogFile(file)
  assert.equal(result.available, true)
  assert.deepEqual(result.counters, { accessLines: 38, measured: 36, unmeasured: 1, untagged: 1, malformed: 1 })
  const stepOne = result.serverTags.find((entry) => entry.step === '1')
  assert.equal(stepOne.count, 30)
  assert.equal(stepOne.p50, 114.5)
  assert.ok(stepOne.p95 > 127 && stepOne.p95 < 129)
  const stepTwo = result.serverTags.find((entry) => entry.step === '2')
  assert.equal(stepTwo.count, 5)
  assert.equal(stepTwo.requests, 6)
  assert.equal(stepTwo.p95, null)
  assert.equal(stepTwo.max, 12000)
  assert.equal(stepTwo.slow, 1)
  assert.deepEqual(stepTwo.statusCounts, { 200: 5, 502: 1 })
  assert.equal(result.serverOverallTags[0].count, 35)
  assert.equal(await aggregateAccessLogFile(path.join(dir, 'missing.log')), null)
  fs.writeFileSync(file, '{"level":"info","logger":"http.log.access.log0","duration":0.1,"status":200,"perf_tag":""}\n')
  assert.equal((await aggregateAccessLogFile(file)).available, false)
  assert.equal(RESOURCE_QUERIES.find((query) => query.id === 'serverP95').label, 'Proxy latency histogram p95 (all traffic, 10 s cap)')
})

test('item 5: p95 needs 20 samples, p99 needs 100, slow calls are counted', async () => {
  const four = summarize([100, 102, 105, 60000])
  assert.equal(four.p95, null)
  assert.equal(four.p99, null)
  assert.equal(four.max, 60000)
  assert.equal(four.count, 4)
  assert.notEqual(summarize(Array.from({ length: 20 }, (_, index) => index)).p95, null)
  assert.equal(summarize(Array.from({ length: 99 }, (_, index) => index)).p99, null)
  assert.notEqual(summarize(Array.from({ length: 100 }, (_, index) => index)).p99, null)
  assert.equal(gatedQuantile({ count: 4, p95: 51016 }, 'p95'), null)
  assert.equal(gatedQuantile({ count: 50, p95: 300, p99: 400 }, 'p99'), null)
  const rows = [
    { name: 'few', count: 4, p95: 51016, max: 60000, slow: 1 },
    { name: 'many', count: 50, p95: 900, max: 1000, slow: 0 },
  ]
  assert.deepEqual(worstEndpoints(rows).map((entry) => entry.name), ['many'])
  assert.deepEqual(lowSampleSlowTags(rows).map((entry) => entry.name), ['few'])
  const lines = []
  for (let index = 0; index < 4; index += 1) lines.push(row({ ts: 1000 + index, value: index === 3 ? 26000 : 100, name: 'search.list:noHit' }))
  lines.push(row({ metric: 'om_journey_duration', ts: 1001, value: 900, extra: 'journey=search&step=1' }))
  lines.push(row({ metric: 'browser_web_vital_inp', ts: 1001, value: 300, extra: 'step=1' }))
  const result = await aggregateCsvFile(writeCsv(lines))
  const tag = result.overallTags[0]
  assert.equal(tag.p95, null)
  assert.equal(tag.slow, 1)
  assert.equal(tag.max, 26000)
  assert.equal(result.journeys[0].p95, null)
  assert.equal(result.webVitals[0].p95, null)
  assert.equal(result.webVitals[0].max, 300)
  assert.equal(result.steps[0].readP95, null)
})

test('item 6: failed, timed-out and 409 samples stay out of the latency series', async () => {
  assert.equal(classifyResponse({ expected_response: 'true', status: '200' }), 'ok')
  assert.equal(classifyResponse({ expected_response: 'true', status: '409' }), 'conflict')
  assert.equal(classifyResponse({ status: '302' }), 'ok')
  assert.equal(classifyResponse({ status: '502' }), 'failed')
  assert.equal(classifyResponse({}), 'unknown')
  const lines = []
  for (let index = 0; index < 30; index += 1) lines.push(row({ ts: 1000 + index, value: 200 + index, name: 'people.update', group: 'write' }))
  lines.push(row({ ts: 1031, value: 5, name: 'people.update', group: 'write', status: 502, expected: false }))
  lines.push(row({ ts: 1032, value: 7, name: 'people.update', group: 'write', status: 502, expected: false }))
  lines.push(row({ ts: 1033, value: 60003, name: 'people.update', group: 'write', status: 0, expected: false }))
  lines.push(row({ ts: 1034, value: 40, name: 'people.update', group: 'write', status: 409, expected: true }))
  lines.push(row({ ts: 1035, value: 59500, name: 'slow.ok', group: 'read' }))
  lines.push(row({ ts: 1036, value: 59000, name: 'slow.ok', group: 'read' }))
  const result = await aggregateCsvFile(writeCsv(lines))
  const update = result.overallTags.find((entry) => entry.name === 'people.update')
  assert.equal(update.count, 30)
  assert.equal(update.requests, 34)
  assert.equal(update.max, 229)
  assert.equal(update.failed, 3)
  assert.equal(update.failedP50, 7)
  assert.equal(update.conflicts, 1)
  assert.deepEqual(update.statusCounts, { 0: 1, 409: 1, 502: 2 })
  assert.equal(update.errorRate, 3 / 34)
  assert.equal(update.conflictRate, 1 / 34)
  assert.equal(update.censored, true)
  assert.equal(update.censoredCount, 1)
  const slow = result.overallTags.find((entry) => entry.name === 'slow.ok')
  assert.equal(slow.censored, true)
  assert.equal(slow.censoredCount, 1)
  assert.deepEqual(result.steps[0].statusCounts, { 0: 1, 409: 1, 502: 2 })
  assert.equal(result.steps[0].failed, 3)
  assert.equal(result.steps[0].conflicts, 1)
  const budget = errorBudget(result.overallTags)
  assert.equal(budget.requests, 36)
  assert.equal(budget.errorRate, 3 / 36)
  const [cells] = tagTableRows([update], {})
  assert.match(cells.at(-1), /censored \(1 at the client timeout\); failed 3 \(p50 7\.0 ms\): 0 \(no response\)×1, 502×2/)
  const shortTimeout = await aggregateCsvFile(writeCsv([row({ ts: 1, value: 29900 })]), { timeoutMs: 30000 })
  assert.equal(shortTimeout.overallTags[0].censored, true)
  assert.equal(clientTimeoutMs({}), 60000)
  assert.equal(clientTimeoutMs({ httpTimeoutMs: 30000 }), 30000)
  assert.equal(clientTimeoutMs({ k6Env: { HTTP_TIMEOUT: '90s' } }), 90000)
})

test('item 7: measured 0 and false are unmeasured; malformed rows are skipped and counted', async () => {
  assert.equal(isMeasured({ measured: '0', step: '1' }), false)
  assert.equal(isMeasured({ measured: 'false', step: '1' }), false)
  assert.equal(isMeasured({ measured: '1', step: '1' }), true)
  const header = parseCsvLine(HEADER)
  assert.equal(rowFromFields(header, parseCsvLine(row({ ts: 1, value: '' }))), null)
  assert.equal(rowFromFields(header, parseCsvLine(row({ ts: 1, value: 'abc' }))), null)
  assert.equal(rowFromFields(header, parseCsvLine('http_req_duration,1000,12.5,,,,true,read,GET,people.li')), null)
  const lines = [
    row({ ts: 1000, value: 100 }),
    row({ ts: 1001, value: 9999, extra: 'step=1&stage=hold&measured=0' }),
    row({ ts: 1002, value: '' }),
    'http_req_duration,1003,12.5,,,,true,read,GET,people.li',
  ]
  const result = await aggregateCsvFile(writeCsv(lines, { gzip: false }))
  assert.equal(result.overallTags.length, 1)
  assert.equal(result.overallTags[0].count, 1)
  assert.equal(result.overallTags[0].max, 100)
  assert.equal(result.counters.malformedRows, 2)
  assert.equal(result.counters.excludedRows, 1)
})

test('item 7: a truncated gzip still yields the rows read so far', async () => {
  const lines = []
  for (let index = 0; index < 20000; index += 1) lines.push(row({ ts: 1000 + index, value: 100 + (index * 7919) % 1000, name: `tag.${index % 97}` }))
  const full = fs.readFileSync(writeCsv(lines))
  const dir = tempDir()
  const file = path.join(dir, 'metrics.csv.gz')
  fs.writeFileSync(file, full.subarray(0, Math.floor(full.length / 2)))
  const result = await aggregateCsvFile(file)
  assert.ok(result.counters.truncated, 'truncation is recorded')
  const read = result.overallTags.reduce((total, entry) => total + entry.requests, 0)
  assert.ok(read > 1000 && read < 20000, String(read))
})

test('item 8: steps report the planned target, hold-only latency and trimmed windows', async () => {
  const lines = [row({ metric: 'vus', ts: 1000, value: 10 }), row({ metric: 'vus', ts: 1500, value: 30 })]
  for (let index = 0; index < 400; index += 1) lines.push(row({ ts: 1000 + index, value: 100, extra: 'step=1&stage=hold&measured=1' }))
  for (let index = 0; index < 100; index += 1) lines.push(row({ ts: 1400 + index, value: 5000, extra: 'step=2&stage=ramp&measured=1' }))
  for (let index = 0; index < 400; index += 1) lines.push(row({ ts: 1500 + index, value: 300, extra: 'step=2&stage=hold&measured=1' }))
  const result = await aggregateCsvFile(writeCsv(lines))
  const stepTwo = result.steps[1]
  assert.equal(stepTwo.requests, 500)
  assert.equal(stepTwo.holdRequests, 400)
  assert.equal(stepTwo.readP95, 300)
  assert.equal(stepTwo.latencyFrom, 'hold')
  assert.equal(result.tags.find((entry) => entry.step === '2').max, 300)
  assert.equal(result.counters.rampRows, 100)
  const planned = applyPlan(result.steps, { warmupSeconds: 60, steps: [{ step: '1', targetVus: 10, rampSeconds: 120, holdSeconds: 600 }, { step: '2', targetVus: 25, rampSeconds: 120, holdSeconds: 600 }] })
  assert.deepEqual(planned.map((step) => [step.targetVus, step.observedMaxVus]), [[10, 10], [25, 30]])
  assert.deepEqual(stepTableRows(planned).map((cells) => cells.slice(0, 3)), [['1', 10, 10], ['2', 25, 30]])
  assert.equal(applyPlan(result.steps, null)[1].targetVus, null)
  const windows = buildWindows({ startedAt: '2026-12-03T00:00:00Z', finishedAt: '2026-12-03T01:00:00Z' }, planned)
  assert.deepEqual(windows[2], { name: 'step 2', from: 1560, to: 1899, trimmedSeconds: 60 })
  const knee = detectSaturation([
    { step: '1', vus: 13, targetVus: 10, requests: 100, throughput: 10, errorRate: 0, readP95: 100 },
    { step: '2', vus: 30, targetVus: 25, requests: 100, throughput: 25, errorRate: 0, readP95: 500 },
  ])
  assert.equal(knee.vus, 25)
  assert.equal(knee.vusKind, 'target')
  assert.equal(isStepScenario({ scenario: 'step' }), true)
  assert.equal(isStepScenario({ scenario: 'interference', profile: 'step' }, WORKLOAD), false)
  assert.equal(isStepScenario({ scenario: 'stress' }), false)
  const rampOnly = await aggregateCsvFile(writeCsv([row({ ts: 1, value: 100, extra: 'step=1&stage=ramp' }), row({ ts: 2, value: 120, extra: 'step=1&stage=ramp' })]))
  assert.equal(rampOnly.overallTags[0].count, 2)
})

test('item 9: abort wording depends on the exit code', () => {
  const tail = { windowSeconds: 120, requests: 2331, failed: 140, errorRate: 140 / 2331, statusCounts: { 0: 20, 502: 120 } }
  assert.deepEqual(abortLines({ k6ExitCode: 0 }, tail), [])
  assert.match(abortLines({ k6ExitCode: 99 }, tail)[0], /code 99: a k6 threshold failed/)
  const vu = abortLines({ k6ExitCode: 108 }, tail)[0]
  assert.match(vu, /aborted from inside one VU: that VU's own error window tripped; this is not a run-wide error rate/)
  assert.match(vu, /last 120 s of the run: 2331 requests, 6\.01% errors \(statuses 0 \(no response\)×20, 502×120\)/)
  const watchdog = abortLines({ k6ExitCode: 105, safetyAbort: { rule: 'error-rate', at: '2026-12-03T10:00:00Z', windowSeconds: 120, errorRate: 0.25, requests: 400, statusCounts: { 502: 100 } } }, tail)[0]
  assert.match(watchdog, /stopped by the orchestrator watchdog, rule `error-rate` at 2026-12-03T10:00:00Z: 25\.00% errors over 400 requests in 120 s \(statuses 502×100\)/)
  assert.match(abortLines({ k6ExitCode: 105 }, null)[0], /no `safetyAbort` record/)
})

function writeRun(dir, run, lines, { accessLines = null, summary = null, pg = null } = {}) {
  fs.mkdirSync(path.join(dir, 'raw', 'logs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run))
  if (lines) writeCsv(lines, { dir: path.join(dir, 'raw') })
  if (accessLines) fs.writeFileSync(path.join(dir, 'raw', 'logs', 'tls.log'), `${accessLines.join('\n')}\n`)
  if (summary) fs.writeFileSync(path.join(dir, 'raw', 'summary.json'), JSON.stringify(summary))
  if (pg) fs.writeFileSync(path.join(dir, 'raw', 'pg-snapshot.json'), JSON.stringify(pg))
}

function stepRunLines() {
  const lines = [row({ metric: 'vus', ts: 1796288000, value: 10 })]
  for (let index = 0; index < 60; index += 1) lines.push(row({ ts: 1796288000 + index, value: 100 + index }))
  for (let index = 0; index < 4; index += 1) lines.push(row({ ts: 1796288100 + index, value: index === 3 ? 60000 : 200, name: 'search.list:noHit', status: index === 3 ? 0 : 200, expected: index !== 3 }))
  lines.push(row({ ts: 1796288110, value: 19700, name: 'heavy.sort' }))
  for (let index = 0; index < 25; index += 1) lines.push(row({ ts: 1796288111 + index, value: 19700 + index, name: 'heavy.sort' }))
  return lines
}

test('items 4, 8–13: a generated report carries the new sections and no double units', async () => {
  const root = tempDir()
  const dir = path.join(root, '2026-12-03-M-step-x')
  const run = baseRun({
    runId: '2026-12-03-M-step-x', scenario: 'step', profile: 'step', k6ExitCode: 108, harnessSha: 'cafe1234', restoredAt: '2026-12-03T03:50:00Z',
    plan: { warmupSeconds: 60, steps: [{ step: '1', targetVus: 25, rampSeconds: 120, holdSeconds: 600 }] },
    params: { workload: 'perf-v1', workloadHash: 'w123', catalogHash: 'c456' }, statementsWindow: 'measured', statementsResetAt: '2026-12-03T04:02:00Z',
    indexCoverage: { ok: false, rows: [{ entityId: 'customers:customer_entity', records: 100000, indexed: 0, tokenEntities: 0, needsTokens: true, matches: false }] },
  })
  const access = []
  for (let index = 0; index < 60; index += 1) access.push(accessLine({ duration: (40 + index) / 1000, tag: 'people.list:list|1|1' }))
  const pg = { database: { stats: { cache_hit_ratio: 0.99 } }, topByTotal: [], topByMean: [], autoExplain: [{ durationMs: 19700, at: 'x', plan: 'Seq Scan' }], genericPlans: [{ ok: true, queryid: '1', plan: 'Index Scan' }] }
  writeRun(dir, run, stepRunLines(), { accessLines: access, pg })
  await generateReport(dir, { targetName: 'vps-a', workload: WORKLOAD })
  const markdown = fs.readFileSync(path.join(dir, 'report.md'), 'utf8')
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'))
  assert.doesNotMatch(markdown, / s ms/)
  assert.match(markdown, /p95 19\.7 s over 26 successful samples/)
  assert.match(markdown, /auto_explain \(the plan that ran\) 19\.7 s at x/)
  assert.match(markdown, /generic plan \(not the plan the app ran\) for queryid 1/)
  assert.match(markdown, /Statements window: measured requests only/)
  assert.match(markdown, /aborted from inside one VU/)
  assert.match(markdown, /\| Target VUs \| Observed max VUs \|/)
  assert.match(markdown, /Saturation point: (step 1 \(target 25 VUs\)|not reached)/)
  assert.match(markdown, /Server p50 ms \| Server p95 ms/)
  assert.match(markdown, /Compare rounds on the "Server p50 \/ p95" columns/)
  assert.doesNotMatch(markdown, /compare rounds on the server-side p95 above/)
  assert.match(markdown, /\*\*FAIL\*\*: customers:customer_entity records 100000, indexed 0, token entities 0 \(needs tokens\)/)
  assert.match(markdown, /Index coverage check failed/)
  assert.match(markdown, /aaaa \(from the image label\)/)
  assert.match(markdown, /cafe1234/)
  assert.match(markdown, /2026-12-03T03:50:00Z/)
  assert.match(markdown, /workload hash w123, catalog hash c456/)
  assert.match(markdown, /`search\.list:noHit` 0 of 3 above 10 s \(max 200 ms, censored at the client timeout\)/)
  assert.equal(json.serverOverallTags[0].count, 60)
  assert.equal(json.steps[0].targetVus, 25)
  assert.equal(json.thresholds.sampleRules.p95MinSamples, 20)
  assert.deepEqual(json.thresholds.saturation, WORKLOAD.saturation)
  assert.deepEqual(json.thresholds.reference, WORKLOAD.reference)
  assert.equal(json.saturationEvaluated, true)
  assert.equal(json.tail.requests, 74)
  await assert.rejects(generateReport(dir, { targetName: 'vps-other', workload: WORKLOAD }), /recorded on target "vps-a" but the current target is "vps-other"/)
})

test('items 8, 11, 12: other scenarios skip saturation; old runs get honest labels', async () => {
  const root = tempDir()
  const dir = path.join(root, '2026-12-03-M-interference-x')
  const run = baseRun({ runId: '2026-12-03-M-interference-x', scenario: 'interference', profile: 'interference', gitShaSource: undefined, indexCoverage: undefined, harnessSha: undefined })
  const lines = []
  for (let index = 0; index < 60; index += 1) lines.push(row({ ts: 1796288000 + index, value: 100, expected: index > 5, status: index > 5 ? 200 : 500, extra: 'step=injection' }))
  writeRun(dir, run, lines, { pg: { database: {}, topByTotal: [], topByMean: [] } })
  await generateReport(dir, { workload: WORKLOAD })
  const markdown = fs.readFileSync(path.join(dir, 'report.md'), 'utf8')
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'))
  assert.match(markdown, /Saturation point: not evaluated for this scenario/)
  assert.equal(json.saturation, null)
  assert.equal(json.saturationEvaluated, false)
  assert.match(markdown, /observed max \(window overlaps the next ramp in runs before 2026-12-03\)/)
  assert.match(markdown, /from the checkout, not from the image/)
  assert.match(markdown, /not recorded \(run predates the coverage check/)
  assert.match(markdown, /No server-side per-request number exists for this run/)
  assert.match(markdown, /\*\*includes warm-up\*\*/)
  assert.match(statementsWindowText({ statementsWindow: 'run', statementsResetAt: 't' }), /includes warm-up/)
})

test('item 10: regeneration keeps resources when Prometheus has no samples', async () => {
  const kept = { available: true, errors: [], metrics: [{ id: 'serverP95', label: 'Server-side p95 (Caddy)', unit: 'seconds', rows: [{ label: 'total', window: 'run', avg: 1, max: 10, samples: 158 }] }] }
  const empty = { available: true, errors: [], metrics: [{ id: 'cpu', label: 'CPU cores', unit: 'cores', rows: [{ label: 'app', window: 'run', avg: null, max: null, samples: 0 }] }] }
  assert.equal(resourceSampleCount(empty, 'run'), 0)
  const chosen = chooseResources(empty, kept)
  assert.match(chosen.keptFromPreviousReport, /returned no samples for the run window/)
  assert.equal(chosen.metrics[0].label, 'Proxy latency histogram p95 (all traffic, 10 s cap)')
  assert.equal(chooseResources(kept, empty), kept)
  assert.equal(chooseResources(empty, null), empty)
  assert.match(chooseResources({ available: false, errors: ['fetch failed'], metrics: [] }, kept).keptFromPreviousReport, /not reachable \(fetch failed\)/)
  const root = tempDir()
  const dir = path.join(root, '2026-12-03-M-baseline-x')
  writeRun(dir, baseRun({ runId: '2026-12-03-M-baseline-x' }), stepRunLines())
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ overallTags: [{ name: 'x' }], resources: kept, thresholds: { reference: { readP95Ms: 400 }, saturation: WORKLOAD.saturation } }))
  await generateReport(dir, { workload: WORKLOAD })
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'))
  assert.equal(json.resources.metrics[0].rows[0].samples, 158)
  const markdown = fs.readFileSync(path.join(dir, 'report.md'), 'utf8')
  assert.match(markdown, /These rows were kept from the earlier `report\.json`/)
  assert.match(markdown, /Proxy latency histogram p95 \(all traffic, 10 s cap\) \| total \| run \| 1000 ms \| 10\.0 s \|/)
  assert.match(markdown, /thresholds in `workload\.json` differ .*reference was \{"readP95Ms":400\}/)
  fs.rmSync(path.join(dir, 'raw'), { recursive: true })
  await assert.rejects(generateReport(dir, { workload: WORKLOAD }), /refusing to overwrite the existing report/)
})

test('item 11: tagRowsFromSummary reads the real summary.json shape', async () => {
  const metrics = {
    'http_req_duration{name:people.list:list,group:read}': { values: { med: 10, 'p(95)': 20, max: 40, avg: 12, min: 1 } },
    'http_req_failed{name:people.list:list,group:read}': { values: { rate: 0.2 } },
  }
  const rows = tagRowsFromSummary({ scenario: 'baseline', runId: 'r', params: {}, k6: { metrics } })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].p95, 20)
  assert.equal(tagRowsFromSummary({ metrics }).length, 1)
  assert.equal(tagRowsFromSummary(null).length, 0)
  const root = tempDir()
  const dir = path.join(root, '2026-12-03-M-baseline-s')
  writeRun(dir, baseRun({ runId: '2026-12-03-M-baseline-s' }), null, { summary: { scenario: 'baseline', k6: { metrics } } })
  await generateReport(dir, { workload: WORKLOAD })
  assert.match(fs.readFileSync(path.join(dir, 'report.md'), 'utf8'), /\| people\.list:list \| read \| all \| – \| 10\.0 \| 20\.0 \|/)
})

test('item 13: units are printed once', () => {
  assert.equal(formatUnit(19.7, 'seconds'), '19.7 s')
  assert.equal(formatUnit(0.25, 'seconds'), '250 ms')
  assert.equal(formatMsUnit(10000), '10.0 s')
  assert.equal(formatMsUnit(12.34), '12.3 ms')
  assert.equal(formatMsUnit(null), null)
  assert.equal(tagTableHeaders({ server: true }).length, tagTableHeaders().length + 3)
})
