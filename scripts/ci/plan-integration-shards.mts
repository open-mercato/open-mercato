import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  discoverIntegrationSpecFiles,
  filterIntegrationSpecsForModules,
  parseIntegrationModuleList,
} from '../../packages/cli/src/lib/testing/integration-discovery.ts'

export const FULL_SUITE_SHARD_COUNT = 15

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

export function planIntegrationShards(projectRoot: string, modulesValue: string | undefined): ShardPlan {
  const modules = parseIntegrationModuleList(modulesValue)
  const discovered = discoverIntegrationSpecFiles(projectRoot, path.join(projectRoot, '.ai', 'qa', 'tests', '__legacy_disabled__'))
  const total = discovered.length
  if (modules.size === 0) {
    return { selected: total, total, specsPerShard: Math.ceil(total / FULL_SUITE_SHARD_COUNT), matrix: shardMatrix(FULL_SUITE_SHARD_COUNT) }
  }
  const selected = filterIntegrationSpecsForModules(discovered, modules).length
  return {
    selected,
    total,
    specsPerShard: Math.ceil(total / FULL_SUITE_SHARD_COUNT),
    matrix: shardMatrix(planShardCount(selected, total)),
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  process.stdout.write(`${JSON.stringify(planIntegrationShards(projectRoot, process.argv[2]))}\n`)
}
