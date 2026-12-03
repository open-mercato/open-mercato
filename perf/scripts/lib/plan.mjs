import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { buildTimeline, interferenceSteps, interferenceVus, resolveProfileSteps, timelinePlan } from '../../k6/lib/pure/stages.js'
import { normalizeWorkload } from '../../k6/lib/pure/workload.js'

const PROFILE_SCENARIOS = ['step', 'stress', 'soak']

function optionalNumber(value) {
  const parsed = Number(value)
  return value === undefined || value === null || value === true || value === '' || !Number.isFinite(parsed) ? NaN : parsed
}

export function buildRunPlan({ scenario, profile, workload: rawWorkload, knee }) {
  const workload = normalizeWorkload(rawWorkload)
  const kneeVus = optionalNumber(knee)
  if (PROFILE_SCENARIOS.includes(scenario)) {
    const definition = workload.profiles[profile]
    if (!definition) return null
    return timelinePlan(buildTimeline(resolveProfileSteps(definition, { kneeVus }), { warmup: workload.warmup }))
  }
  if (scenario === 'interference') {
    const settings = workload.interference
    return timelinePlan(buildTimeline(interferenceSteps(settings, interferenceVus(settings, { kneeVus })), { warmup: workload.warmup }))
  }
  return null
}

export function fileHash(path) {
  if (!existsSync(path)) return null
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

export function slimIndexCoverage(coverage) {
  if (!coverage || !Array.isArray(coverage.rows)) return null
  return {
    ok: coverage.ok === true,
    rows: coverage.rows.map(({ entityId, records, indexed, tokenEntities, needsTokens, matches }) => ({ entityId, records, indexed, tokenEntities: tokenEntities ?? null, needsTokens: Boolean(needsTokens), matches: Boolean(matches) })),
    tenants: Array.isArray(coverage.tenants) ? coverage.tenants : [],
  }
}
