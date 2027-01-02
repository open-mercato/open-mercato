import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  discoverMonorepoIntegrationSpecFiles,
  filterIntegrationSpecsForModules,
  parseIntegrationModuleList,
} from '../../packages/cli/src/lib/testing/integration-discovery.ts'

export const FULL_SUITE_SHARD_COUNT = 15
const SPEC_LOAD_MS = 350
const alphabeticalOrder = new Intl.Collator('en').compare

export type ShardPlan = {
  selected: number
  total: number
  specsPerShard: number
  matrix: string[]
}

export function shardMatrix(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${index + 1}/${count}`)
}

export function planShardCount(selected: number, total: number, maxShards: number = FULL_SUITE_SHARD_COUNT): number {
  if (selected <= 0 || total <= 0) return 1
  const specsPerShard = Math.ceil(total / maxShards)
  return Math.min(maxShards, Math.max(1, Math.ceil(selected / specsPerShard)))
}

export function assignIntegrationSpecs(specPaths: string[], count: number, durationsMs: Record<string, number>) {
  if (!durationsMs || typeof durationsMs !== 'object' || Array.isArray(durationsMs)) {
    throw new Error('Invalid integration shard duration table')
  }
  const weights = Object.values(durationsMs).sort((left, right) => left - right)
  if (weights.length === 0 || weights.some((weight) => !Number.isSafeInteger(weight) || weight <= 0)) {
    throw new Error('Invalid integration shard duration table')
  }
  if (!Number.isInteger(count) || count < 1 || count > specPaths.length || new Set(specPaths).size !== specPaths.length ||
    specPaths.some((specPath) => !specPath || /[,\r\n]/.test(specPath))) {
    throw new Error('Cannot partition the selected integration specs')
  }
  const middle = Math.floor(weights.length / 2)
  const median = weights.length % 2 === 0 ? (weights[middle - 1] + weights[middle]) / 2 : weights[middle]
  const orderedSpecs = [...specPaths].sort(alphabeticalOrder)
  // Half-millisecond units keep the search integral even for a fractional median.
  const specWeights = orderedSpecs.map((spec) =>
    2 * ((Object.hasOwn(durationsMs, spec) ? durationsMs[spec] : median) + SPEC_LOAD_MS))
  let lower = specWeights.reduce((largest, weight) => Math.max(largest, weight), 0)
  let upper = specWeights.reduce((sum, weight) => sum + weight, 0)
  if (!Number.isSafeInteger(upper)) throw new Error('Integration shard weights exceed the safe integer range')

  // Find the smallest feasible maximum weight across contiguous slices.
  while (lower < upper) {
    const limit = lower + Math.floor((upper - lower) / 2)
    let sliceCount = 1
    let sliceWeight = 0
    for (const weight of specWeights) {
      if (sliceWeight + weight > limit) {
        sliceCount++
        sliceWeight = 0
      }
      sliceWeight += weight
    }
    if (sliceCount > count) lower = limit + 1
    else upper = limit
  }

  const slices: string[][] = []
  let start = 0
  let sliceWeight = 0
  for (const [index, weight] of specWeights.entries()) {
    const mustLeaveOnePerShard = orderedSpecs.length - index === count - slices.length - 1
    if (index > start && (sliceWeight + weight > lower || mustLeaveOnePerShard)) {
      slices.push(orderedSpecs.slice(start, index))
      start = index
      sliceWeight = 0
    }
    sliceWeight += weight
  }
  slices.push(orderedSpecs.slice(start))
  return { include: shardMatrix(count).map((shard, index) => ({ shard, specs: slices[index].join(',') })) }
}

export function planIntegrationShards(projectRoot: string, modulesValue: string | undefined, assignmentsFile?: string): ShardPlan {
  const modules = parseIntegrationModuleList(modulesValue)
  const discovered = discoverMonorepoIntegrationSpecFiles(projectRoot)
  const total = discovered.length
  const selected = filterIntegrationSpecsForModules(discovered, modules)
  const count = modules.size === 0 ? FULL_SUITE_SHARD_COUNT : planShardCount(selected.length, total)
  if (assignmentsFile && count > 1) {
    try {
      const { durationsMs } = JSON.parse(readFileSync(path.join(projectRoot, 'scripts', 'ci', 'integration-shard-weights.json'), 'utf8'))
      const assignments = assignIntegrationSpecs(selected.map((spec) => spec.path), count, durationsMs)
      writeFileSync(assignmentsFile, JSON.stringify(assignments))
    } catch (error) {
      console.warn('Weighted integration sharding unavailable. Using Playwright --shard.', error)
    }
  }
  return { selected: selected.length, total, specsPerShard: Math.ceil(total / FULL_SUITE_SHARD_COUNT), matrix: shardMatrix(count) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  process.stdout.write(`${JSON.stringify(planIntegrationShards(projectRoot, process.argv[2], process.argv[3]))}\n`)
}
