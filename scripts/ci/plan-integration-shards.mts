// Plans the ephemeral-integration matrix: which specs run and how they are split into shards.
// The selection inputs come from the base-commit resolver (scripts/ci/resolve-ci-scope.mts); this
// file only applies them to the specs discovered in the PR checkout. It is a scope control file:
// a PR that edits it runs the full suite (SCOPE_CONTROL_PATHS).
//
// Modes:
// - full: every discovered spec, FULL_SUITE_SHARD_COUNT shards.
// - specs: the exact spec paths a spec-only PR changed.
// - closest: specs owned by the modules whose code changed, plus changed spec files. A module
//   with no owned spec falls back to the specs that depend on it. ci-area:* modules
//   (`areaModules`) keep the wide module filter: owned, dependent and module-less specs. An empty
//   selection falls back to the wide filter over `modules`.
// - module: the wide module filter over `modules` (a base resolver without closestModules).
//
// Shards are balanced by measured spec duration (scripts/ci/integration-spec-durations.json),
// and each shard gets its own explicit spec list, so Playwright loads only that shard's files
// instead of the whole suite before applying --shard.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR,
  discoverIntegrationSpecFiles,
  filterIntegrationSpecsForModules,
  filterIntegrationSpecsForPaths,
  parseIntegrationModuleList,
  parseIntegrationSpecList,
} from '../../packages/cli/src/lib/testing/integration-discovery.ts'
import { readSpecDurations } from './integration-spec-durations.mts'

export const FULL_SUITE_SHARD_COUNT = 15
export const TARGET_SHARD_SECONDS = 240
const FALLBACK_SPEC_SECONDS = 5

export type PlanMode = 'full' | 'specs' | 'closest' | 'module'

export type PlanInput = {
  modules?: string
  closestModules?: string
  areaModules?: string
  changedSpecs?: string
  specs?: string
}

export type ShardPlan = {
  mode: PlanMode
  selected: number
  total: number
  estimatedSeconds: number
  matrix: string[]
  shards: string[][]
}

export type PlannableSpec = {
  path: string
  moduleName: string | null
  requiredModules: string[]
}

export function shardMatrix(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${index + 1}/${count}`)
}

export function planShardCount(estimatedSeconds: number, selected: number, targetSeconds: number = TARGET_SHARD_SECONDS): number {
  if (selected <= 0 || estimatedSeconds <= 0) return 1
  const count = Math.ceil(estimatedSeconds / targetSeconds)
  return Math.min(FULL_SUITE_SHARD_COUNT, selected, Math.max(1, count))
}

export function specSeconds(specs: readonly string[], durations: Record<string, number>): Map<string, number> {
  const known = Object.values(durations)
  const fallback = known.length > 0 ? known.reduce((sum, value) => sum + value, 0) / known.length : FALLBACK_SPEC_SECONDS
  return new Map(specs.map((spec) => [spec, durations[spec] ?? fallback]))
}

// Longest-processing-time first: each spec, slowest first, goes to the least-loaded shard.
export function balanceShards(seconds: Map<string, number>, count: number): string[][] {
  const shards = Array.from({ length: count }, () => ({ load: 0, specs: [] as string[] }))
  const ordered = [...seconds.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  for (const [spec, duration] of ordered) {
    let target = shards[0]
    for (const shard of shards) if (shard.load < target.load) target = shard
    target.specs.push(spec)
    target.load += duration
  }
  return shards.map((shard) => shard.specs.sort()).filter((specs) => specs.length > 0)
}

const normalizeModule = (moduleId: string): string => moduleId.trim().toLowerCase()

export function selectClosestSpecs<T extends PlannableSpec>(
  discovered: T[],
  closestModules: Set<string>,
  changedSpecs: Set<string>,
): T[] {
  const selected = new Set<T>(changedSpecs.size > 0 ? filterIntegrationSpecsForPaths(discovered, changedSpecs) : [])
  for (const moduleId of closestModules) {
    const owned = discovered.filter((spec) => spec.moduleName !== null && normalizeModule(spec.moduleName) === moduleId)
    const chosen = owned.length > 0
      ? owned
      : discovered.filter((spec) => spec.requiredModules.some((required) => normalizeModule(required) === moduleId))
    for (const spec of chosen) selected.add(spec)
  }
  return discovered.filter((spec) => selected.has(spec))
}

export function selectSpecs<T extends PlannableSpec>(discovered: T[], input: PlanInput): { mode: PlanMode; specs: T[] } {
  const exact = parseIntegrationSpecList(input.specs)
  if (exact.size > 0) return { mode: 'specs', specs: filterIntegrationSpecsForPaths(discovered, exact) }
  const modules = parseIntegrationModuleList(input.modules)
  if (modules.size === 0) return { mode: 'full', specs: discovered }
  if (input.closestModules === undefined) return { mode: 'module', specs: filterIntegrationSpecsForModules(discovered, modules) }
  const closest = parseIntegrationModuleList(input.closestModules)
  const wide = parseIntegrationModuleList(input.areaModules)
  const selected = new Set<T>([
    ...selectClosestSpecs(discovered, closest, parseIntegrationSpecList(input.changedSpecs)),
    ...(wide.size > 0 ? filterIntegrationSpecsForModules(discovered, wide) : []),
  ])
  if (selected.size === 0) return { mode: 'module', specs: filterIntegrationSpecsForModules(discovered, modules) }
  return { mode: 'closest', specs: discovered.filter((spec) => selected.has(spec)) }
}

export function planFromSpecs(
  discovered: PlannableSpec[],
  input: PlanInput,
  durations: Record<string, number>,
): ShardPlan {
  const { mode, specs } = selectSpecs(discovered, input)
  const seconds = specSeconds(specs.map((spec) => spec.path), durations)
  const estimatedSeconds = Math.round([...seconds.values()].reduce((sum, value) => sum + value, 0))
  const count = mode === 'full'
    ? Math.min(FULL_SUITE_SHARD_COUNT, Math.max(1, specs.length))
    : planShardCount(estimatedSeconds, specs.length)
  const shards = specs.length > 0 ? balanceShards(seconds, count) : []
  return {
    mode,
    selected: specs.length,
    total: discovered.length,
    estimatedSeconds,
    matrix: shardMatrix(Math.max(1, shards.length)),
    shards,
  }
}

// Discovery runs without the env and module metadata filters: the planner's list must be a
// superset of what any shard discovers with its own environment, because a shard intersects its
// explicit list with its own discovery (.ai/qa/tests/playwright.config.ts).
export function discoverPlannableSpecs(projectRoot: string): PlannableSpec[] {
  const previous = process.env[SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR]
  process.env[SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR] = '1'
  try {
    return discoverIntegrationSpecFiles(projectRoot, path.join(projectRoot, '.ai', 'qa', 'tests', '__legacy_disabled__'))
  } finally {
    if (previous === undefined) delete process.env[SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR]
    else process.env[SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR] = previous
  }
}

export function planIntegrationShards(projectRoot: string, input: PlanInput | string | undefined): ShardPlan {
  const normalized: PlanInput = typeof input === 'object' ? input : { modules: input ?? '' }
  return planFromSpecs(discoverPlannableSpecs(projectRoot), normalized, readSpecDurations(projectRoot)?.specs ?? {})
}

export function parsePlanArgs(argv: readonly string[]): PlanInput {
  const input: PlanInput = {}
  const keys: Record<string, keyof PlanInput> = {
    '--modules': 'modules',
    '--closest-modules': 'closestModules',
    '--area-modules': 'areaModules',
    '--changed-specs': 'changedSpecs',
    '--specs': 'specs',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const key = keys[argv[index]]
    if (key) {
      input[key] = argv[index + 1] ?? ''
      index += 1
    } else if (input.modules === undefined) {
      input.modules = argv[index]
    }
  }
  return input
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  process.stdout.write(`${JSON.stringify(planIntegrationShards(projectRoot, parsePlanArgs(process.argv.slice(2))))}\n`)
}
