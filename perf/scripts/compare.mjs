#!/usr/bin/env node
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkComparability, compareTagRows, comparisonBasis, countChanges, exitCodeOf, indexCoverageState, NOISE_BAND } from './lib/guard.mjs'
import { gatedQuantile, SAMPLE_RULES } from './lib/stats.mjs'
import { readJsonFile } from './lib/state.mjs'
import { markdownTable, formatMs, formatDelta } from './lib/markdown.mjs'

function shortHash(value) {
  if (!value) return null
  const text = String(value)
  return text.startsWith('sha256:') ? text.slice(7, 19) : text.slice(0, 12)
}

function rttCell(run, key) {
  const before = run.rtt?.[key]
  const after = run.rttAfter?.[key]
  if (before === undefined && after === undefined) return null
  return `${before ?? '–'} → ${after ?? '–'} ms`
}

function headerRows(runA, runB, guard) {
  const pair = (label, read) => [label, read(runA), read(runB)]
  return [
    pair('Build (gitSha)', (run) => (run.gitSha ? `${shortHash(run.gitSha)} (${run.gitShaSource === 'image-label' ? 'image label' : 'checkout, unreliable'})` : null)),
    pair('Image', (run) => shortHash(run.imageDigest)),
    pair('Env hash', (run) => shortHash(run.envHash)),
    pair('Snapshot', (run) => run.snapshotId ?? null),
    pair('k6 exit code', (run) => exitCodeOf(run)),
    pair('RTT p50 before → after', (run) => rttCell(run, 'p50')),
    pair('RTT p95 before → after', (run) => rttCell(run, 'p95')),
    ['RTT p50 used for the adjustment', guard.rttA ? `${guard.rttA.p50.toFixed(1)} ms` : null, guard.rttB ? `${guard.rttB.p50.toFixed(1)} ms` : null],
    pair('Index coverage', (run) => indexCoverageState(run)),
    pair('Workload', (run) => run.params?.workload ?? null),
    pair('Started', (run) => run.startedAt ?? null),
  ]
}

function saturationText(report) {
  if (report.saturationEvaluated === false) return 'not evaluated for this scenario'
  return report.saturation ? `step ${report.saturation.step} (${report.saturation.vusKind ?? 'observed max'} ${report.saturation.vus} VUs)` : 'none'
}

function trustLines(basis, counts, guard) {
  const lines = []
  if (basis.id === 'server') {
    lines.push('**Column to trust: `Δ srv p50`** (server-side duration per request from the proxy access log; the generator network is not in it). The k6 columns are shown for reference.')
  } else if (basis.id === 'rtt-bracket') {
    lines.push('**Columns to trust: `Δ p50` and `Δ adj p50` together, and only where they agree.** No server-side per-request durations exist for both runs. Raw `Δ p50` contains the whole difference in network path; `Δ adj p50` removes one calibrated round trip per run, which can over-correct (the calibration is a keep-alive health call from the host, not a k6 request). The application change of a tag lies between the two. `Δ p95` is raw and has no adjustment.')
  } else {
    lines.push('**No column can be trusted for small differences:** the RTT of at least one run is unknown and no server-side durations exist. Raw k6 deltas include the network path.')
  }
  lines.push(`On that basis, ${counts.slower} of ${counts.compared} tags are more than ${NOISE_BAND * 100}% slower in b and ${counts.faster} more than ${NOISE_BAND * 100}% faster. Noise note: ${NOISE_BAND * 100}% is a reading aid, not a tested noise band; repeats of one build on one snapshot have differed by more on fast tags, and p95 at n = 50 is set by 2–3 samples. A count is not a regression finding by itself.`)
  if (guard.flags.some((flag) => flag.kind === 'rtt-shift')) lines.push('**RTT differs between the runs:** do not read raw `Δ p50` / `Δ p95` as an application change.')
  return lines
}

export function buildComparisonMarkdown({ runA, runB, reportA, reportB, guard, forced }) {
  const context = { ...guard, serverA: reportA.serverOverallTags ?? null, serverB: reportB.serverOverallTags ?? null }
  const rows = compareTagRows(reportA.overallTags ?? [], reportB.overallTags ?? [], context)
  const basis = comparisonBasis(context)
  const counts = countChanges(rows, basis)
  const lines = [`# Compare ${runA.runId} → ${runB.runId}`, '']
  if (!guard.comparable) {
    lines.push(`> **Not comparable**${forced ? ' (forced)' : ''}: ${guard.mismatches.map((entry) => `${entry.key} ${entry.a} ≠ ${entry.b}`).join('; ')}`, '')
  }
  lines.push(markdownTable(['', `a: ${runA.runId}`, `b: ${runB.runId}`], headerRows(runA, runB, guard)))
  for (const flag of guard.flags) lines.push(`- flag (${flag.kind}): ${flag.message}`)
  if (guard.flags.length) lines.push('')
  lines.push(...trustLines(basis, counts, guard).flatMap((line) => [line, '']))
  const stepRows = (reportB.steps ?? []).map((step) => {
    const before = (reportA.steps ?? []).find((entry) => entry.step === step.step)
    return [step.step, step.targetVus ?? null, step.observedMaxVus ?? step.vus, formatMs(before?.readP95), formatMs(step.readP95), formatDelta(before?.readP95 && step.readP95 ? (step.readP95 - before.readP95) / before.readP95 : null), before?.throughput?.toFixed(1), step.throughput?.toFixed(1)]
  })
  lines.push('## Steps', '', markdownTable(['Step', 'Target VUs', 'Observed max VUs b', 'Read p95 a', 'Read p95 b', 'Δ (raw k6)', 'Req/s a', 'Req/s b'], stepRows))
  const server = basis.id === 'server'
  const headers = ['Tag', 'p50 a', 'p50 b', 'Δ p50', 'adj p50 a', 'adj p50 b', 'Δ adj p50', ...(server ? ['srv p50 a', 'srv p50 b', 'Δ srv p50', 'srv p95 a', 'srv p95 b', 'Δ srv p95'] : []), 'p95 a', 'p95 b', 'Δ p95', 'n a', 'n b', 'Note']
  lines.push('## Tags (all measured steps)', '', `Milliseconds. \`adj\` = k6 p50 minus that run's RTT p50, clamped at 0; \`–\` when the RTT is unknown or the adjusted value is too small for a ratio. p95 is shown for n ≥ ${SAMPLE_RULES.p95MinSamples} only.`, '', markdownTable(
    headers,
    rows.map((row) => [
      row.name, formatMs(row.aP50), formatMs(row.bP50), formatDelta(row.deltaP50),
      formatMs(row.aAdjP50), formatMs(row.bAdjP50), formatDelta(row.deltaAdjP50),
      ...(server ? [formatMs(row.aServerP50), formatMs(row.bServerP50), formatDelta(row.deltaServerP50), formatMs(row.aServerP95), formatMs(row.bServerP95), formatDelta(row.deltaServerP95)] : []),
      formatMs(row.aP95), formatMs(row.bP95), formatDelta(row.deltaP95), row.aCount, row.bCount, row.note,
    ]),
  ))
  lines.push(`Saturation: a = ${saturationText(reportA)}, b = ${saturationText(reportB)}`)
  return `${lines.join('\n')}\n`
}

export function compareRunDirs(dirA, dirB, { force = false } = {}) {
  const runA = readJsonFile(join(dirA, 'run.json'))
  const runB = readJsonFile(join(dirB, 'run.json'))
  const guard = checkComparability(runA, runB)
  if (!guard.comparable && !force) {
    const reasons = guard.mismatches.map((entry) => `${entry.key}: ${entry.a} vs ${entry.b}${entry.reason ? ` (${entry.reason})` : ''}`).join('; ')
    const error = new Error(`[perf] runs are not comparable (${reasons}). Pass --force to compare anyway.`)
    error.exitCode = 3
    throw error
  }
  const reportA = readJsonFile(join(dirA, 'report.json'))
  const reportB = readJsonFile(join(dirB, 'report.json'))
  return buildComparisonMarkdown({ runA, runB, reportA, reportB, guard, forced: force })
}

async function main() {
  const args = process.argv.slice(2)
  const force = args.includes('--force')
  const dirs = args.filter((arg) => !arg.startsWith('--'))
  if (dirs.length !== 2) {
    process.stderr.write('Usage: node perf/scripts/compare.mjs <run-dir-a> <run-dir-b> [--force]\n')
    process.exit(2)
  }
  const markdown = compareRunDirs(resolve(dirs[0]), resolve(dirs[1]), { force })
  process.stdout.write(markdown)
  process.stderr.write(`compared ${basename(dirs[0])} → ${basename(dirs[1])}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exit(error.exitCode ?? 1)
  })
}
