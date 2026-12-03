import { SAMPLE_RULES, rttShiftExceeds, RTT_SHIFT_RULE } from './stats.mjs'

const DEFAULT_SATURATION = { p95Factor: 2, maxErrorRate: 0.01, minThroughputGrowthRatio: 0.8 }

export function detectSaturation(steps, criteria = {}) {
  const settings = { ...DEFAULT_SATURATION, ...criteria }
  const measured = steps.filter((step) => step.requests > 0)
  if (!measured.length) return null
  const vusOf = (step) => step.targetVus ?? step.vus
  const reference = measured[0]
  for (let index = 0; index < measured.length; index += 1) {
    const current = measured[index]
    const reasons = []
    if (current.errorRate > settings.maxErrorRate) {
      reasons.push(`error rate ${(current.errorRate * 100).toFixed(2)}% > ${(settings.maxErrorRate * 100).toFixed(2)}%`)
    }
    if (index > 0 && reference.readP95 && current.readP95 && current.readP95 > settings.p95Factor * reference.readP95) {
      reasons.push(`read p95 ${current.readP95.toFixed(0)} ms > ${settings.p95Factor}x step ${reference.step} (${reference.readP95.toFixed(0)} ms)`)
    }
    const previous = measured[index - 1]
    if (previous && vusOf(previous) > 0 && vusOf(current) > vusOf(previous) && previous.throughput && current.throughput !== null) {
      const vuGrowth = vusOf(current) / vusOf(previous) - 1
      const throughputGrowth = current.throughput / previous.throughput - 1
      if (throughputGrowth < settings.minThroughputGrowthRatio * vuGrowth) {
        reasons.push(`throughput grew ${(throughputGrowth * 100).toFixed(0)}% for ${(vuGrowth * 100).toFixed(0)}% more VUs`)
      }
    }
    if (reasons.length) return { step: current.step, vus: vusOf(current), vusKind: current.targetVus ? 'target' : 'observed max', reasons }
  }
  return null
}

export function worstEndpoints(overallTags, limit = 3) {
  return [...overallTags]
    .filter((row) => row.count >= SAMPLE_RULES.p95MinSamples && row.p95 !== null && row.p95 !== undefined)
    .sort((left, right) => right.p95 - left.p95)
    .slice(0, limit)
}

export function errorBudget(overallTags) {
  let total = 0
  let failed = 0
  let conflicts = 0
  for (const row of overallTags) {
    const requests = row.requests ?? row.count ?? 0
    total += requests
    failed += row.failed ?? (row.errorRate ?? 0) * requests
    conflicts += row.conflicts ?? (row.conflictRate ?? 0) * requests
  }
  return { requests: total, errorRate: total ? failed / total : 0, conflictRate: total ? conflicts / total : 0 }
}

export function lowSampleSlowTags(overallTags) {
  return overallTags
    .filter((row) => row.count < SAMPLE_RULES.p95MinSamples && ((row.slow ?? 0) > 0 || row.censored))
    .sort((left, right) => (right.max ?? 0) - (left.max ?? 0))
}

export function isStepScenario(run, workload = {}) {
  if (run.scenario === 'step') return true
  if (run.scenario && run.scenario !== 'step') return false
  return workload.profiles?.[run.profile]?.kind === 'steps'
}

export function applyPlan(steps, plan) {
  const planned = new Map((plan?.steps ?? []).map((entry) => [String(entry.step), entry]))
  return steps.map((step) => {
    const entry = planned.get(String(step.step))
    return { ...step, observedMaxVus: step.observedMaxVus ?? step.vus, targetVus: entry && Number.isFinite(Number(entry.targetVus)) ? Number(entry.targetVus) : step.targetVus ?? null }
  })
}

const REMOTE_RTT_P50_MS = 5
const P95_SPREAD = { factor: 1.5, slackMs: 10 }

export const NETWORK_RULES = { remoteRttP50Ms: REMOTE_RTT_P50_MS, p95Spread: P95_SPREAD, p50Shift: RTT_SHIFT_RULE, p95GrowthFactor: 2 }

export function networkAssessment(run) {
  const before = run.rtt ?? null
  const after = run.rttAfter ?? null
  const remote = Boolean(before && before.p50 > REMOTE_RTT_P50_MS)
  const reasons = []
  for (const [label, sample] of [['before', before], ['after', after]]) {
    if (!sample) continue
    if (Number.isFinite(sample.p50) && Number.isFinite(sample.p95) && sample.p95 > P95_SPREAD.factor * sample.p50 + P95_SPREAD.slackMs) {
      reasons.push(`RTT p95 ${sample.p95} ms is more than ${P95_SPREAD.factor} × p50 + ${P95_SPREAD.slackMs} ms (p50 ${sample.p50} ms) ${label} the run`)
    }
    if (sample.failures > 0) reasons.push(`${sample.failures} calibration failures ${label} the run`)
  }
  if (before && after && rttShiftExceeds(before.p50, after.p50)) {
    reasons.push(`RTT p50 moved during the run (${before.p50} → ${after.p50} ms, limit max(${RTT_SHIFT_RULE.absoluteMs} ms, ${RTT_SHIFT_RULE.relative * 100}%))`)
  }
  if (before && after && before.p95 > 0 && after.p95 > 2 * before.p95) reasons.push(`RTT p95 doubled during the run (${before.p95} → ${after.p95} ms)`)
  return { remote, noisy: reasons.length > 0, reasons }
}
