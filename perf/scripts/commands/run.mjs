import { existsSync, mkdirSync, chmodSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { envHash, notableEnv } from '../lib/env.mjs'
import { runProcess } from '../lib/exec.mjs'
import { log, loadContext, requireTier } from '../lib/context.mjs'
import { assertTargetAcknowledged, isLocalValidation } from '../lib/target.mjs'
import { buildIdentity, datasetAgeDays, hardwareFacts, harnessSha, imageDigest, queryMigrationHead, readDeployedModuleList } from '../lib/sutinfo.mjs'
import { buildRunPlan, fileHash, slimIndexCoverage } from '../lib/plan.mjs'
import { databaseMarkerProblem, readDatabaseMarker, writeDatabaseMarker } from '../lib/restore-marker.mjs'
import { createWatchdog, describeSafetyAbort, promInstant } from '../lib/watchdog.mjs'
import { parseDuration } from '../../k6/lib/pure/stages.js'
import { readJsonFile, writeJsonFile, writeTextFile } from '../lib/state.mjs'
import { APP_SERVICES, CONFIG_DIR, RESULTS_DIR, statePath, tierDataDir } from '../lib/paths.mjs'
import { calibrate } from '../calibrate.mjs'
import { capturePgSnapshot, resetStatements } from '../pg-snapshot.mjs'
import { generateReport } from '../report.mjs'
import { compareRunDirs } from '../compare.mjs'
import { DEFAULT_PROFILES, HTTP_TIMEOUT_SECONDS, K6_IMAGE, SCENARIO_FILES, generatorCompose, k6Environment, k6RunArgs } from './generator.mjs'

const LOG_SERVICES = [...APP_SERVICES, 'postgres', 'redis', 'meilisearch', 'tls']

export function buildRunId({ date, tier, scenario, label }) {
  const safeLabel = String(label ?? 'run').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'run'
  return `${date}-${tier}-${scenario}-${safeLabel}`
}

function uniqueRunDir(runId) {
  let candidate = runId
  let suffix = 2
  while (existsSync(join(RESULTS_DIR, candidate))) {
    candidate = `${runId}-${suffix}`
    suffix += 1
  }
  return { runId: candidate, dir: join(RESULTS_DIR, candidate) }
}

export function assertRunnable({ restoreMarker, tier, scenario, allowUnverifiedIndex = false }) {
  if (!restoreMarker) throw new Error('[perf] no restore marker (perf/.state/last-restore.json); run perf/bin/perf restore --tier <T> first')
  if (restoreMarker.loadPhaseRanSince) throw new Error(`[perf] a load phase already ran since the last restore (${restoreMarker.restoredAt}); run perf/bin/perf restore --tier ${restoreMarker.tier}`)
  if (restoreMarker.tier !== tier) throw new Error(`[perf] the SUT holds tier ${restoreMarker.tier}, not ${tier}; restore tier ${tier} first`)
  if (!SCENARIO_FILES[scenario]) throw new Error(`[perf] unknown scenario ${scenario}; use one of ${Object.keys(SCENARIO_FILES).join(', ')}`)
  if (restoreMarker.indexCoverage?.ok !== true && !allowUnverifiedIndex) {
    const reason = restoreMarker.indexCoverage ? 'failed its entity_indexes / search token coverage check' : 'was taken before the coverage check existed'
    throw new Error(`[perf] snapshot ${restoreMarker.snapshotId} ${reason}, so a slow query cannot be told apart from a missing index row. Seed and snapshot again, or pass --allow-unverified-index to run anyway (it is recorded in run.json and the report)`)
  }
}

export function k6ContainerName(runId) {
  return `om-perf-k6-${String(runId).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-')}`
}

export function describeK6Exit(exitCode, safetyAbort) {
  if (exitCode === 0) return null
  if (safetyAbort) return `the run was stopped by the safety watchdog: ${describeSafetyAbort(safetyAbort)}. Stop and report before continuing`
  if (exitCode === 99) return 'a k6 threshold failed (exit 99); if it was an abortOnFail safety threshold the run ended early. Stop and report before continuing'
  if (exitCode === 105) return 'k6 was interrupted from outside (exit 105)'
  if (exitCode === 108) return 'a k6 script aborted the test (exit 108): the per-VU safety rule or a setup failure. Stop and report before continuing'
  return `k6 failed with exit code ${exitCode}`
}

async function k6Version(target) {
  mkdirSync(statePath('k6-lint'), { recursive: true })
  const result = await runProcess('docker', generatorCompose(target, { offline: true }, ['run', '--rm', '--no-deps', 'k6', 'version']), { allowFail: true, env: { PERF_OUT_DIR: statePath('k6-lint') } })
  return result.stdout.trim().split('\n')[0] || K6_IMAGE
}

async function collectLogs(sut, since, rawDir) {
  for (const service of LOG_SERVICES) {
    const result = await sut.compose(['logs', '--no-color', '--no-log-prefix', '--since', since, service], { allowFail: true })
    writeTextFile(join(rawDir, 'logs', `${service}.log`), `${result.stdout}${result.stderr}`)
  }
}

async function buildRunMetadata(context, { runId, scenario, profile, tier, flags, restoreMarker, watchdogArmed }) {
  const { target, sut, sutEnv, database, deployEnv } = context
  const manifest = readJsonFile(join(tierDataDir(tier), 'manifest.json'), null)
  const modules = await readDeployedModuleList(sut)
  const identity = await buildIdentity(sut)
  const workloadPath = join(CONFIG_DIR, 'workload.json')
  const workload = readJsonFile(workloadPath)
  return {
    runId,
    scenario,
    profile,
    tier,
    label: flags.label ?? null,
    gitSha: identity.gitSha,
    gitShaSource: identity.gitShaSource,
    checkoutSha: identity.checkoutSha,
    harnessSha: await harnessSha(),
    imageDigest: identity.imageId ?? await imageDigest(sut, `open-mercato/app:${deployEnv}`),
    modules: modules.staticIds,
    conditionalModules: modules.conditionalIds,
    modulesSource: modules.source,
    envHash: envHash(sutEnv),
    envNotable: notableEnv(sutEnv),
    hardwareProfile: target.HARDWARE_PROFILE,
    hardware: await hardwareFacts(sut),
    generatorLocation: target.GENERATOR_LOCATION,
    targetName: target.PERF_TARGET_NAME,
    rtt: null,
    k6Version: await k6Version(target),
    migrationHead: await queryMigrationHead(sut, database),
    migrationsAppliedOnRestore: Boolean(restoreMarker.migrationsApplied),
    datasetAnchor: manifest?.anchor ?? null,
    datasetAgeDays: datasetAgeDays(manifest?.anchor),
    datasetChecksum: manifest?.checksum ?? null,
    datasetSeed: manifest?.seed ?? null,
    snapshotId: restoreMarker.snapshotId,
    restoredAt: restoreMarker.restoredAt ?? null,
    indexCoverage: slimIndexCoverage(restoreMarker.indexCoverage),
    indexCoverageWaived: restoreMarker.indexCoverage?.ok !== true,
    plan: buildRunPlan({ scenario, profile, workload, knee: flags.knee }),
    startedAt: null,
    finishedAt: null,
    statementsResetAt: null,
    statementsWindow: 'run',
    statementsRequestsBefore: 0,
    params: {
      samples: flags.samples ?? null,
      knee: flags.knee ?? null,
      workload: workload.name ?? null,
      workloadHash: fileHash(workloadPath),
      catalogHash: fileHash(join(tierDataDir(tier), 'catalog.json')),
      excludeJourneys: typeof flags['exclude-journeys'] === 'string' ? flags['exclude-journeys'] : null,
    },
    httpTimeoutMs: HTTP_TIMEOUT_SECONDS * 1000,
    safetyMode: watchdogArmed ? 'watchdog' : 'per-vu',
    safetyAbort: null,
    localValidation: isLocalValidation(target),
    k6ExitCode: null,
  }
}

async function runK6(target, { scenario, profile, runId, tier, rawDir, flags, watchdogArmed }) {
  const environment = k6Environment({ target, tier, scenario, profile, runId, samples: flags.samples, knee: flags.knee, label: flags.label, excludeJourneys: flags['exclude-journeys'], safetyAbort: !watchdogArmed })
  const envArgs = Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`])
  const args = generatorCompose(target, {}, ['run', '--rm', '--no-deps', '--name', k6ContainerName(runId), ...envArgs, 'k6', ...k6RunArgs({ scenario, runId, prometheus: Boolean(target.PROM_RW_URL) })])
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '12345'
  const gid = typeof process.getgid === 'function' ? String(process.getgid()) : '12345'
  const result = await runProcess('docker', args, { capture: false, allowFail: true, env: { PERF_OUT_DIR: rawDir, PERF_UID: uid, PERF_GID: gid } })
  return result.code
}

async function stopK6(runId) {
  const result = await runProcess('docker', ['kill', '--signal', 'INT', k6ContainerName(runId)], { allowFail: true })
  if (result.code !== 0) log(`could not signal the k6 container (${result.stderr.trim().slice(0, 200)}); stop it by hand with: docker kill --signal INT ${k6ContainerName(runId)}`)
}

function watchdogSettings() {
  const safety = readJsonFile(join(CONFIG_DIR, 'workload.json')).safety ?? {}
  const windowSeconds = parseDuration(safety.errorWindow ?? '2m') || 120
  return { windowSeconds, maxErrorRate: Number(safety.maxErrorRate ?? 0.2) }
}

function startWatchdog({ target, sut, database, metadata, dir, scenario }) {
  const resetOnMeasured = (metadata.plan?.warmupSeconds ?? 0) > 0 || scenario === 'baseline'
  const watchdog = createWatchdog({
    runId: metadata.runId,
    settings: watchdogSettings(),
    query: (expr) => promInstant(target.PROM_QUERY_URL, expr),
    log,
    onMeasured: async ({ at, requestsBefore }) => {
      if (!resetOnMeasured) return
      await resetStatements(sut, database)
      metadata.statementsResetAt = new Date().toISOString()
      metadata.statementsWindow = 'measured'
      metadata.statementsRequestsBefore = requestsBefore
      writeJsonFile(join(dir, 'run.json'), metadata)
      log(`warm-up is over (first measured request seen at ${at}); pg_stat_statements reset so the database section covers the measured window`)
    },
    onAbort: async (abort) => {
      metadata.safetyAbort = abort
      writeJsonFile(join(dir, 'run.json'), metadata)
      log(`SAFETY ABORT: ${describeSafetyAbort(abort)}; stopping k6`)
      await stopK6(metadata.runId)
    },
  })
  watchdog.start()
  return watchdog
}

export async function run(positional, flags) {
  const scenario = positional[0]
  if (!scenario) throw new Error('[perf] usage: perf/bin/perf run <smoke|baseline|step|stress|soak|interference|browser> [--tier T] [--profile P] [--label L] [--samples N] [--knee N] [--exclude-journeys a,b] [--allow-unverified-index]')
  const context = loadContext()
  const { target, sut, database } = context
  assertTargetAcknowledged(target, flags)
  const restoreMarker = readJsonFile(statePath('last-restore.json'), null)
  const tier = requireTier(flags.tier ?? restoreMarker?.tier ?? 'S')
  assertRunnable({ restoreMarker, tier, scenario, allowUnverifiedIndex: Boolean(flags['allow-unverified-index']) })
  for (const required of [join(tierDataDir(tier), 'catalog.json'), statePath('users.json')]) {
    if (!existsSync(required)) throw new Error(`[perf] missing ${required}`)
  }
  const markerProblem = databaseMarkerProblem(restoreMarker, await readDatabaseMarker(sut, database))
  if (markerProblem) throw new Error(`[perf] ${markerProblem}; run perf/bin/perf restore --tier ${tier}`)
  const profile = flags.profile ?? DEFAULT_PROFILES[scenario]
  const watchdogArmed = Boolean(target.PROM_RW_URL && target.PROM_QUERY_URL)
  if (!watchdogArmed) log('PROM_RW_URL or PROM_QUERY_URL is not set: the run-wide safety watchdog is off and k6 falls back to its per-VU error window')
  const date = new Date().toISOString().slice(0, 10)
  const { runId, dir } = uniqueRunDir(buildRunId({ date, tier, scenario, label: flags.label ?? profile }))
  const rawDir = join(dir, 'raw')
  mkdirSync(rawDir, { recursive: true })
  chmodSync(rawDir, 0o777)
  const metadata = await buildRunMetadata(context, { runId, scenario, profile, tier, flags, restoreMarker, watchdogArmed })
  if (metadata.indexCoverageWaived) log('running on a dataset without a passed index coverage check (--allow-unverified-index); the report says so')
  log(`calibrating RTT against ${target.CALIBRATE_URL}`)
  metadata.rtt = await calibrate(target.CALIBRATE_URL, { samples: 30 })
  if (metadata.rtt.failures > 0) throw new Error(`[perf] ${metadata.rtt.failures}/30 calibration requests to ${target.CALIBRATE_URL} failed; the target is not healthy or not the configured SUT`)
  writeJsonFile(statePath('last-restore.json'), { ...restoreMarker, loadPhaseRanSince: true, lastRunId: runId })
  await writeDatabaseMarker(sut, database, { tier, snapshotId: restoreMarker.snapshotId, restoredAt: restoreMarker.restoredAt, loadRunId: runId })
  await resetStatements(sut, database)
  metadata.startedAt = new Date().toISOString()
  metadata.statementsResetAt = metadata.startedAt
  writeJsonFile(join(dir, 'run.json'), metadata)
  log(`run ${runId}: k6 ${SCENARIO_FILES[scenario]} profile ${profile}`)
  const watchdog = watchdogArmed ? startWatchdog({ target, sut, database, metadata, dir, scenario }) : null
  let exitCode
  try {
    exitCode = await runK6(target, { scenario, profile, runId, tier, rawDir, flags, watchdogArmed })
  } finally {
    if (watchdog) watchdog.stop()
  }
  metadata.finishedAt = new Date().toISOString()
  metadata.k6ExitCode = exitCode
  metadata.rttAfter = await calibrate(target.CALIBRATE_URL, { samples: 30 })
  writeJsonFile(join(dir, 'run.json'), metadata)
  log(`k6 exited with ${exitCode}; capturing the database snapshot and logs`)
  const totalRequests = readRequestCount(rawDir)
  const requestCount = totalRequests === null ? null : Math.max(0, totalRequests - metadata.statementsRequestsBefore)
  await capturePgSnapshot(sut, { database, since: metadata.statementsResetAt ?? metadata.startedAt, requestCount, outDir: rawDir })
  await collectLogs(sut, metadata.startedAt, rawDir)
  const result = await generateReport(dir, { promUrl: target.PROM_QUERY_URL, targetName: target.PERF_TARGET_NAME })
  log(`report: ${result.reportPath}`)
  const exitMessage = describeK6Exit(exitCode, metadata.safetyAbort)
  if (exitMessage) log(exitMessage)
  return exitCode
}

export function requestCountOf(summary) {
  return summary?.k6?.metrics?.http_reqs?.values?.count ?? summary?.metrics?.http_reqs?.values?.count ?? null
}

function readRequestCount(rawDir) {
  const summaryPath = join(rawDir, 'summary.json')
  if (!existsSync(summaryPath)) return null
  return requestCountOf(readJsonFile(summaryPath))
}

export async function report(positional, flags) {
  const runDir = positional[0]
  if (!runDir) throw new Error('[perf] usage: perf/bin/perf report <run-dir>')
  const { target } = loadContext({ requireSutEnv: false })
  const result = await generateReport(resolve(runDir), { promUrl: flags.prom ?? target.PROM_QUERY_URL, targetName: target.PERF_TARGET_NAME })
  log(`report: ${result.reportPath}`)
}

export async function compare(positional, flags) {
  if (positional.length !== 2) throw new Error('[perf] usage: perf/bin/perf compare <run-dir-a> <run-dir-b> [--force]')
  const markdown = compareRunDirs(resolve(positional[0]), resolve(positional[1]), { force: Boolean(flags.force) })
  if (flags.out) writeTextFile(resolve(flags.out), markdown)
  process.stdout.write(markdown)
}
