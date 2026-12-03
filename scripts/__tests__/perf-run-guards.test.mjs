import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { remoteEnvPrefix } from '../../perf/scripts/lib/exec.mjs'
import { buildIdentityEnv, resolveBuildIdentity, DIRTY_LABEL, REVISION_LABEL } from '../../perf/scripts/lib/sutinfo.mjs'
import { databaseMarkerProblem, parseRestoreComment, restoreCommentSql } from '../../perf/scripts/lib/restore-marker.mjs'
import { buildRunPlan, slimIndexCoverage } from '../../perf/scripts/lib/plan.mjs'
import { WATCHDOG_DEFAULTS, createWatchdog, describeSafetyAbort, evaluateWatchdog, watchdogQueries } from '../../perf/scripts/lib/watchdog.mjs'
import { describeK6Exit, k6ContainerName, requestCountOf } from '../../perf/scripts/commands/run.mjs'
import { k6Environment } from '../../perf/scripts/commands/generator.mjs'
import { migrationHeadProblem, waitForBackgroundWork } from '../../perf/scripts/commands/data.mjs'
import { buildTimeline, interferenceSteps, interferenceVus, resolveProfileSteps, timelinePlan } from '../../perf/k6/lib/pure/stages.js'
import { perfTagValue } from '../../perf/k6/lib/pure/misc.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const workload = JSON.parse(fs.readFileSync(path.join(repoRoot, 'perf', 'config', 'workload.json'), 'utf8'))
const SHA = '0123456789abcdef0123456789abcdef01234567'

test('build identity comes from the image label and falls back to the checkout', () => {
  assert.deepEqual(resolveBuildIdentity({ labels: { [REVISION_LABEL]: SHA, [DIRTY_LABEL]: 'false' }, checkoutSha: 'other' }), { gitSha: SHA, gitShaSource: 'image-label' })
  assert.deepEqual(resolveBuildIdentity({ labels: { [REVISION_LABEL]: SHA, [DIRTY_LABEL]: 'true' }, checkoutSha: 'other' }), { gitSha: `${SHA}-dirty`, gitShaSource: 'image-label' })
  assert.deepEqual(resolveBuildIdentity({ labels: { [REVISION_LABEL]: SHA }, checkoutSha: 'other' }), { gitSha: `${SHA}-dirty`, gitShaSource: 'image-label' })
  assert.deepEqual(resolveBuildIdentity({ labels: { [REVISION_LABEL]: 'unknown' }, checkoutSha: 'other' }), { gitSha: 'other', gitShaSource: 'checkout' })
  assert.deepEqual(resolveBuildIdentity({ labels: null, checkoutSha: null }), { gitSha: null, gitShaSource: 'checkout' })
  assert.deepEqual(buildIdentityEnv({ sha: SHA, dirty: false }), { PERF_BUILD_REVISION: SHA, PERF_BUILD_DIRTY: 'false' })
  assert.deepEqual(buildIdentityEnv({ sha: null, dirty: null }), { PERF_BUILD_REVISION: 'unknown', PERF_BUILD_DIRTY: 'unknown' })
})

test('the perf compose overlay labels the app image with the build identity', () => {
  const compose = fs.readFileSync(path.join(repoRoot, 'perf', 'sut', 'compose.perf.yml'), 'utf8')
  assert.ok(compose.includes(`${REVISION_LABEL}: \${PERF_BUILD_REVISION:-unknown}`))
  assert.ok(compose.includes(`${DIRTY_LABEL}: \${PERF_BUILD_DIRTY:-unknown}`))
  assert.ok(compose.includes('auto_explain.log_timing=off'))
})

test('both Caddyfiles write an access log with the perf tag and without request headers', () => {
  for (const name of ['Caddyfile.internal', 'Caddyfile.domain']) {
    const caddyfile = fs.readFileSync(path.join(repoRoot, 'perf', 'sut', 'caddy', name), 'utf8')
    assert.ok(caddyfile.includes('log_append perf_tag {http.request.header.X-Perf-Tag}'), name)
    assert.ok(caddyfile.includes('request>headers delete'), name)
  }
})

test('environment for a remote docker command is quoted and validated', () => {
  assert.equal(remoteEnvPrefix(undefined), '')
  assert.equal(remoteEnvPrefix({ PERF_BUILD_REVISION: SHA, PERF_BUILD_DIRTY: 'a b' }), `env PERF_BUILD_REVISION=${SHA} PERF_BUILD_DIRTY='a b' `)
  assert.throws(() => remoteEnvPrefix({ 'X; rm -rf /': '1' }), /invalid environment variable name/)
})

test('the restore marker round-trips through a database comment', () => {
  const marker = { tier: 'M', snapshotId: "M-abc'x", restoredAt: '2026-12-03T10:00:00.000Z', loadRunId: null }
  const sql = restoreCommentSql('open-mercato', marker)
  assert.match(sql, /^comment on database "open-mercato" is 'om-perf-restore:/)
  const literal = sql.slice(sql.indexOf("'") + 1, sql.lastIndexOf("'")).replace(/''/g, "'")
  assert.deepEqual(parseRestoreComment(literal), marker)
  assert.equal(parseRestoreComment(null), null)
  assert.equal(parseRestoreComment('something else'), null)
  assert.equal(parseRestoreComment('om-perf-restore:{broken'), null)
})

test('a run is refused when the database does not carry the local restore', () => {
  const local = { snapshotId: 'M-1', restoredAt: '2026-12-03T10:00:00.000Z' }
  assert.equal(databaseMarkerProblem(local, { ...local, loadRunId: null }), null)
  assert.match(databaseMarkerProblem(local, null), /carries no restore marker/)
  assert.match(databaseMarkerProblem(local, { ...local, restoredAt: '2026-12-03T11:00:00.000Z', loadRunId: null }), /perf\/\.state says/)
  assert.match(databaseMarkerProblem(local, { ...local, loadRunId: '2026-12-03-M-step-a' }), /already put load on this database/)
})

test('a restore that migrated the copy is detected', () => {
  assert.equal(migrationHeadProblem({ hash: 'a', latest: 'M1' }, { hash: 'a', latest: 'M1' }), null)
  assert.equal(migrationHeadProblem(null, { hash: 'a' }), null)
  assert.match(migrationHeadProblem({ hash: 'a', latest: 'M1' }, { hash: 'b', latest: 'M2' }), /applied migrations on start/)
})

function fakeSut(states) {
  let call = 0
  return {
    compose: async () => ({ code: 0, stdout: states[Math.min(call, states.length - 1)].services.join('\n') }),
    exec: async () => {
      const state = states[Math.min(call, states.length - 1)]
      call += 1
      return { code: 0, stdout: `${state.backlog}\n` }
    },
  }
}

test('restore waits for the worker and an idle queue', async () => {
  const all = ['app', 'worker', 'scheduler', 'postgres']
  let pauses = 0
  await waitForBackgroundWork(fakeSut([{ services: all, backlog: 40 }, { services: all, backlog: 3 }, { services: all, backlog: 0 }]), { stablePolls: 2, intervalMs: 0, pause: async () => { pauses += 1 } })
  assert.equal(pauses, 3)
  await assert.rejects(
    waitForBackgroundWork(fakeSut([{ services: ['app', 'postgres'], backlog: 0 }]), { stablePolls: 1, intervalMs: 0, timeoutMs: 20, pause: () => new Promise((resolve) => setTimeout(resolve, 5)) }),
    /not running: worker, scheduler/,
  )
})

test('the run plan carries the target VUs of every step', () => {
  const plan = buildRunPlan({ scenario: 'step', profile: 'step', workload })
  assert.equal(plan.warmupSeconds, 180)
  assert.deepEqual(plan.steps.map((step) => [step.step, step.targetVus]), [['1', 10], ['2', 25], ['3', 50], ['4', 100], ['5', 200]])
  assert.deepEqual(plan.steps[1], { step: '2', targetVus: 25, rampSeconds: 120, holdSeconds: 600 })
  const stress = buildRunPlan({ scenario: 'stress', profile: 'stress', workload, knee: '25' })
  assert.deepEqual(stress.steps.map((step) => step.step), ['1', '2', '3', 'recovery'])
  assert.deepEqual(buildRunPlan({ scenario: 'interference', profile: 'interference', workload, knee: 25 }).steps.map((step) => step.step), ['control', 'injection', 'recovery'])
  assert.equal(buildRunPlan({ scenario: 'smoke', profile: 'smoke', workload }), null)
  assert.equal(buildRunPlan({ scenario: 'step', profile: 'missing', workload }), null)
})

test('the plan steps match the timeline the k6 scenario builds', () => {
  const timeline = buildTimeline(resolveProfileSteps(workload.profiles.step, {}), { warmup: workload.warmup })
  assert.deepEqual(timelinePlan(timeline), buildRunPlan({ scenario: 'step', profile: 'step', workload }))
  const settings = workload.interference
  assert.equal(interferenceVus(settings, { kneeVus: NaN, interferenceVus: NaN }), Number(settings.vus))
  assert.equal(interferenceVus(settings, { kneeVus: 20 }), Math.max(1, Math.round(20 * Number(settings.kneeFraction))))
  assert.equal(interferenceVus(settings, { interferenceVus: 7 }), 7)
  assert.deepEqual(interferenceSteps(settings, 9).map((step) => step.label), ['control', 'injection', 'recovery'])
})

test('index coverage is copied into run.json without per-tenant detail rows', () => {
  assert.equal(slimIndexCoverage(null), null)
  assert.deepEqual(slimIndexCoverage({ ok: true, failing: [], tenants: [{ label: 'measured', ok: true }], rows: [{ entityId: 'customers:customer_deal', records: 5, indexed: 5, missingIndex: 0, needsTokens: true, tokenEntities: 5, matches: true }] }), {
    ok: true,
    rows: [{ entityId: 'customers:customer_deal', records: 5, indexed: 5, tokenEntities: 5, needsTokens: true, matches: true }],
    tenants: [{ label: 'measured', ok: true }],
  })
})

test('every request carries a header the proxy log can attribute', () => {
  assert.equal(perfTagValue('people.list:list', '2', true), 'people.list:list|2|1')
  assert.equal(perfTagValue('a|b c', 'warmup', false), 'a_b_c|warmup|0')
})

test('k6 gets the journey exclusions, the timeout and the safety mode', () => {
  const target = { BASE_URL: 'https://tls:8443' }
  const armed = k6Environment({ target, tier: 'M', scenario: 'step', profile: 'step', runId: 'r', excludeJourneys: 'heavy.encrypted.sort', safetyAbort: false })
  assert.equal(armed.EXCLUDE_JOURNEYS, 'heavy.encrypted.sort')
  assert.equal(armed.SAFETY_ABORT, '0')
  assert.equal(armed.HTTP_TIMEOUT, '60s')
  const standalone = k6Environment({ target, tier: 'M', scenario: 'step', profile: 'step', runId: 'r', excludeJourneys: true, safetyAbort: true })
  assert.equal(standalone.EXCLUDE_JOURNEYS, undefined)
  assert.equal(standalone.SAFETY_ABORT, '1')
  assert.equal(k6Environment({ target, tier: 'M', scenario: 'lint', runId: 'r' }).SAFETY_ABORT, undefined)
})

test('k6 exit codes are worded by their cause', () => {
  assert.equal(describeK6Exit(0, null), null)
  assert.match(describeK6Exit(99, null), /threshold failed/)
  assert.match(describeK6Exit(108, null), /per-VU safety rule or a setup failure/)
  assert.match(describeK6Exit(105, null), /interrupted from outside/)
  assert.match(describeK6Exit(105, { rule: 'error-rate', errorRate: 0.31, requests: 420, windowSeconds: 120, statusCounts: { 200: 290, 500: 130 } }), /run-wide error rate 31\.0% over 420 requests in the last 120 s \(statuses 200: 290, 500: 130\)/)
  assert.match(describeSafetyAbort({ rule: 'watchdog-blind', windowSeconds: 240 }), /could not read k6 metrics from Prometheus for 240 s/)
  assert.equal(k6ContainerName('2026-12-03-M-step-R3 a'), 'om-perf-k6-2026-12-03-m-step-r3-a')
  assert.equal(requestCountOf({ k6: { metrics: { http_reqs: { values: { count: 12 } } } } }), 12)
  assert.equal(requestCountOf({ metrics: { http_reqs: { values: { count: 7 } } } }), 7)
  assert.equal(requestCountOf({}), null)
})

test('watchdog queries select one run and reject unsafe run ids', () => {
  const queries = watchdogQueries('2026-12-03-M-step-a', 120)
  assert.equal(queries.failed, 'sum(increase(k6_http_reqs_total{run_id="2026-12-03-M-step-a",expected_response="false"}[120s]))')
  assert.equal(queries.measured, 'sum(k6_http_reqs_total{run_id="2026-12-03-M-step-a",measured="1"})')
  assert.throws(() => watchdogQueries('a"} or vector(1) #', 120), /not safe/)
})

test('the watchdog aborts on the run-wide error rate only after a full window', () => {
  const settings = WATCHDOG_DEFAULTS
  const start = { startedAtMs: 0, blindSinceMs: null, measuredSeen: false, lastTotal: null }
  const failing = { seen: true, total: 900, requests: 600, failed: 300, measured: 0 }
  assert.equal(evaluateWatchdog(start, failing, settings, 60000).abort, null)
  assert.deepEqual(evaluateWatchdog(start, failing, settings, 120000).abort, { rule: 'error-rate', windowSeconds: 120, errorRate: 0.5, requests: 600 })
  assert.equal(evaluateWatchdog(start, { ...failing, failed: 120 }, settings, 120000).abort, null)
  assert.equal(evaluateWatchdog(start, { ...failing, requests: 50, failed: 50 }, settings, 120000).abort, null)
})

test('one VU failing all of its requests does not abort a healthy run', () => {
  const start = { startedAtMs: 0, blindSinceMs: null, measuredSeen: false, lastTotal: null }
  const sample = { seen: true, total: 5000, requests: 1600, failed: 16, measured: 4000 }
  assert.equal(evaluateWatchdog(start, sample, WATCHDOG_DEFAULTS, 600000).abort, null)
})

test('the watchdog stops a run it cannot see and reports the first measured request once', () => {
  const settings = WATCHDOG_DEFAULTS
  let state = { startedAtMs: 0, blindSinceMs: null, measuredSeen: false, lastTotal: null }
  let evaluation = evaluateWatchdog(state, { seen: false }, settings, 10000)
  assert.equal(evaluation.abort, null)
  evaluation = evaluateWatchdog(evaluation.state, null, settings, 200000)
  assert.equal(evaluation.abort, null)
  assert.equal(evaluateWatchdog(evaluation.state, { seen: false }, settings, 250000).abort.rule, 'watchdog-blind')
  const recovered = evaluateWatchdog(evaluation.state, { seen: true, total: 10, requests: 10, failed: 0, measured: 0 }, settings, 250000)
  assert.equal(recovered.state.blindSinceMs, null)
  state = recovered.state
  const first = evaluateWatchdog(state, { seen: true, total: 300, requests: 200, failed: 0, measured: 4 }, settings, 260000)
  assert.equal(first.measuredStarted, true)
  assert.equal(first.totalAtSample, 300)
  assert.equal(evaluateWatchdog(first.state, { seen: true, total: 400, requests: 200, failed: 0, measured: 90 }, settings, 275000).measuredStarted, false)
})

test('the watchdog calls its hooks and stops after an abort', async () => {
  let clock = 0
  const responses = {
    total: [{ metric: {}, value: 800 }],
    requests: [{ metric: {}, value: 500 }],
    failed: [{ metric: {}, value: 400 }],
    measured: [{ metric: {}, value: 20 }],
    byStatus: [{ metric: { status: '200' }, value: 100 }, { metric: { status: '502' }, value: 400 }, { metric: { status: '404' }, value: 0.2 }],
  }
  const queries = watchdogQueries('run-1', 120)
  const byExpr = new Map(Object.entries(queries).map(([name, expr]) => [expr, responses[name]]))
  const measured = []
  const aborts = []
  const watchdog = createWatchdog({ runId: 'run-1', query: async (expr) => byExpr.get(expr), now: () => clock, onMeasured: async (event) => measured.push(event), onAbort: async (abort) => aborts.push(abort) })
  clock = 30000
  assert.equal(await watchdog.tick(), null)
  assert.deepEqual(measured.map((event) => event.requestsBefore), [800])
  clock = 130000
  const abort = await watchdog.tick()
  assert.equal(abort.rule, 'error-rate')
  assert.deepEqual(abort.statusCounts, { 200: 100, 502: 400 })
  assert.equal(aborts.length, 1)
  await watchdog.tick()
  assert.equal(aborts.length, 1)
  assert.equal(watchdog.stop(), abort)
})
