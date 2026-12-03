import { gatedQuantile, runRtt, rttShiftExceeds, RTT_SHIFT_RULE, SAMPLE_RULES } from './stats.mjs'

export const COMPARABILITY_KEYS = ['scenario', 'tier', 'profile', 'hardwareProfile', 'generatorLocation', 'modules']

export const DATASET_AGE_LIMIT_DAYS = 7

const TIME_RELATIVE_TAG_PATTERNS = [
  /summary/i,
  /stuck/i,
  /needs-?attention/i,
  /dashboard/i,
  /calendar/i,
  /planned/i,
  /next-interactions/i,
  /customer-todos/i,
  /new-customers/i,
  /new-deals/i,
]

function normalizeValue(key, value) {
  if (key === 'modules') return Array.isArray(value) ? [...value].sort().join(',') : ''
  return value ?? null
}

function headHash(migrationHead) {
  if (!migrationHead) return null
  if (typeof migrationHead === 'string') return migrationHead
  return migrationHead.hash ?? null
}

export function isTimeRelativeTag(name) {
  return TIME_RELATIVE_TAG_PATTERNS.some((pattern) => pattern.test(String(name)))
}

function shortId(value) {
  if (value === null || value === undefined || value === '') return 'n/a'
  const text = String(value)
  return text.startsWith('sha256:') ? text.slice(7, 19) : text.length > 16 ? text.slice(0, 12) : text
}

const PROVENANCE_FLAGS = [
  { kind: 'git-sha', label: 'build (gitSha)', read: (run) => run.gitSha },
  { kind: 'image-digest', label: 'image digest', read: (run) => run.imageDigest },
  { kind: 'env-hash', label: 'SUT env hash', read: (run) => run.envHash },
  { kind: 'k6-version', label: 'k6 version', read: (run) => run.k6Version, full: true },
  { kind: 'params', label: 'workload', read: (run) => run.params?.workload, full: true },
  { kind: 'params', label: 'workload hash', read: (run) => run.params?.workloadHash },
  { kind: 'params', label: 'catalog hash', read: (run) => run.params?.catalogHash },
  { kind: 'params', label: 'samples', read: (run) => run.params?.samples, full: true },
  { kind: 'params', label: 'knee', read: (run) => run.params?.knee, full: true },
]

export function exitCodeOf(run) {
  return typeof run?.k6ExitCode === 'number' ? run.k6ExitCode : null
}

export function indexCoverageState(run) {
  const coverage = run?.indexCoverage
  if (!coverage) return 'not recorded'
  return coverage.ok ? 'ok' : 'FAIL'
}

export function checkComparability(runA, runB) {
  const mismatches = []
  for (const key of COMPARABILITY_KEYS) {
    const left = normalizeValue(key, runA[key])
    const right = normalizeValue(key, runB[key])
    if (left !== right) mismatches.push({ key, a: left, b: right })
  }
  const snapshotA = runA.snapshotId ?? null
  const snapshotB = runB.snapshotId ?? null
  if (snapshotA !== snapshotB) mismatches.push({ key: 'snapshotId', a: snapshotA, b: snapshotB })
  const exitA = exitCodeOf(runA)
  const exitB = exitCodeOf(runB)
  if ((exitA ?? 0) !== 0 || (exitB ?? 0) !== 0) mismatches.push({ key: 'k6ExitCode', a: exitA ?? 'n/a', b: exitB ?? 'n/a', reason: 'a run that did not finish cleanly' })
  const flags = []
  for (const field of PROVENANCE_FLAGS) {
    const left = field.read(runA) ?? null
    const right = field.read(runB) ?? null
    if (left === right) continue
    const show = field.full ? (value) => (value === null ? 'n/a' : String(value)) : shortId
    flags.push({ kind: field.kind, message: `${field.label} differs (${show(left)} vs ${show(right)})` })
  }
  for (const [label, run] of [['a', runA], ['b', runB]]) {
    if (run.gitSha && run.gitShaSource !== 'image-label') {
      flags.push({ kind: 'git-sha-source', message: `run ${label}: gitSha was read from the checkout, not from the image; it does not prove which build was measured` })
    }
  }
  const coverageA = indexCoverageState(runA)
  const coverageB = indexCoverageState(runB)
  if (coverageA === 'FAIL' || coverageB === 'FAIL') {
    flags.push({ kind: 'index-coverage', message: `index coverage check failed (a: ${coverageA}, b: ${coverageB}); search and list numbers are from an incompletely indexed dataset` })
  } else if (coverageA !== coverageB) {
    flags.push({ kind: 'index-coverage', message: `index coverage is ${coverageA} for a and ${coverageB} for b; the index state of one dataset is unknown` })
  }
  const rttA = runRtt(runA)
  const rttB = runRtt(runB)
  if (rttA && rttB && rttShiftExceeds(rttA.p50, rttB.p50)) {
    flags.push({
      kind: 'rtt-shift',
      message: `network RTT p50 differs (${rttA.p50.toFixed(1)} ms vs ${rttB.p50.toFixed(1)} ms, limit max(${RTT_SHIFT_RULE.absoluteMs} ms, ${RTT_SHIFT_RULE.relative * 100}%)); every k6 latency shifts by about ${(rttB.p50 - rttA.p50).toFixed(1)} ms for network reasons alone`,
    })
  }
  const headA = headHash(runA.migrationHead)
  const headB = headHash(runB.migrationHead)
  if (headA !== headB) flags.push({ kind: 'migration-head', message: `migration head differs (${headA ?? 'n/a'} vs ${headB ?? 'n/a'})` })
  for (const [label, run] of [['a', runA], ['b', runB]]) {
    if (typeof run.datasetAgeDays === 'number' && run.datasetAgeDays > DATASET_AGE_LIMIT_DAYS) {
      flags.push({ kind: 'dataset-age', message: `run ${label} dataset is ${run.datasetAgeDays} days old (limit ${DATASET_AGE_LIMIT_DAYS})` })
    }
  }
  const ageDelta = Math.abs((runA.datasetAgeDays ?? 0) - (runB.datasetAgeDays ?? 0))
  const timeRelativeComparable = ageDelta <= DATASET_AGE_LIMIT_DAYS
  if (!timeRelativeComparable) {
    flags.push({ kind: 'time-relative', message: `dataset ages differ by ${ageDelta} days; time-relative tags are not comparable` })
  }
  if (runA.localValidation || runB.localValidation) {
    flags.push({ kind: 'local-validation', message: 'at least one run is a local-validation run; numbers are not baseline numbers' })
  }
  return { comparable: mismatches.length === 0, mismatches, flags, timeRelativeComparable, rttA, rttB }
}

function relative(after, before) {
  if (before === null || before === undefined || after === null || after === undefined || !(before > 0)) return null
  return (after - before) / before
}

function minusRtt(value, rtt) {
  if (value === null || value === undefined || !rtt || !Number.isFinite(rtt.p50)) return null
  return Math.max(0, value - rtt.p50)
}

const ADJUSTED_DELTA_FLOOR_MS = 5

export const NOISE_BAND = 0.1

export function compareTagRows(tagsA, tagsB, { timeRelativeComparable = true, rttA = null, rttB = null, serverA = null, serverB = null } = {}) {
  const index = (rows) => new Map((rows ?? []).map((row) => [row.name, row]))
  const byNameA = index(tagsA)
  const byNameB = index(tagsB)
  const serverByNameA = index(serverA)
  const serverByNameB = index(serverB)
  const names = new Set([...byNameA.keys(), ...byNameB.keys()])
  return [...names].sort().map((name) => {
    const left = byNameA.get(name) ?? null
    const right = byNameB.get(name) ?? null
    const aP95 = gatedQuantile(left, 'p95')
    const bP95 = gatedQuantile(right, 'p95')
    const aAdjP50 = minusRtt(left?.p50, rttA)
    const bAdjP50 = minusRtt(right?.p50, rttB)
    const serverLeft = serverByNameA.get(name) ?? null
    const serverRight = serverByNameB.get(name) ?? null
    const notComparable = !timeRelativeComparable && isTimeRelativeTag(name)
    const notes = []
    if (notComparable) notes.push('not comparable (time-relative)')
    else if (!left) notes.push('only in b')
    else if (!right) notes.push('only in a')
    if (left && right && (aP95 === null || bP95 === null)) notes.push(`n < ${SAMPLE_RULES.p95MinSamples}: no p95`)
    if (left?.censored || right?.censored) notes.push('censored at the client timeout')
    return {
      name,
      aP50: left?.p50 ?? null,
      bP50: right?.p50 ?? null,
      deltaP50: relative(right?.p50, left?.p50),
      aAdjP50,
      bAdjP50,
      deltaAdjP50: aAdjP50 !== null && bAdjP50 !== null && aAdjP50 >= ADJUSTED_DELTA_FLOOR_MS ? relative(bAdjP50, aAdjP50) : null,
      aServerP50: serverLeft?.p50 ?? null,
      bServerP50: serverRight?.p50 ?? null,
      deltaServerP50: relative(serverRight?.p50, serverLeft?.p50),
      aServerP95: gatedQuantile(serverLeft, 'p95'),
      bServerP95: gatedQuantile(serverRight, 'p95'),
      deltaServerP95: relative(gatedQuantile(serverRight, 'p95'), gatedQuantile(serverLeft, 'p95')),
      aP95,
      bP95,
      deltaP95: relative(bP95, aP95),
      aCount: left?.count ?? 0,
      bCount: right?.count ?? 0,
      note: notes.join('; '),
    }
  })
}

export function comparisonBasis({ rttA = null, rttB = null, serverA = null, serverB = null } = {}) {
  if (serverA?.length && serverB?.length) {
    return { id: 'server', deltaKeys: ['deltaServerP50'], label: 'server-side p50 from the proxy access log (no generator network in it)' }
  }
  if (rttA && rttB) {
    return { id: 'rtt-bracket', deltaKeys: ['deltaP50', 'deltaAdjP50'], label: 'k6 p50, raw and after subtracting each run\'s RTT p50, counted only when both agree' }
  }
  return { id: 'raw', deltaKeys: ['deltaP50'], label: 'raw k6 p50 (network included; the RTT of at least one run is unknown)' }
}

export function countChanges(rows, basis, band = NOISE_BAND) {
  let slower = 0
  let faster = 0
  let compared = 0
  for (const row of rows) {
    if (row.note.startsWith('not comparable')) continue
    const deltas = basis.deltaKeys.map((key) => row[key])
    if (deltas.some((delta) => delta === null || delta === undefined)) continue
    compared += 1
    if (deltas.every((delta) => delta > band)) slower += 1
    if (deltas.every((delta) => delta < -band)) faster += 1
  }
  return { slower, faster, compared }
}
