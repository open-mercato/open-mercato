import path from 'node:path'
import {
  formatSeedPerfUsage,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  readOwnersFile,
  type ParseOptionsResult as SharedParseOptionsResult,
  type SeedPerfOptions as SharedSeedPerfOptions,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_PROFILE_IDS, type PerfProfileId } from './profile'

export { readOwnersFile }

export const CUSTOMERS_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<PerfProfileId> = {
  moduleName: 'customers',
  profiles: PERF_PROFILE_IDS,
  defaultProfile: 'perf-v1',
  requireOwnersFile: true,
  defaultOutDir: (tier) => path.join('.mercato', 'perf-seed', tier),
}

export const SEED_PERF_USAGE = formatSeedPerfUsage(CUSTOMERS_PERF_OPTIONS_CONFIG)

export type SeedPerfOptions = SharedSeedPerfOptions<PerfProfileId>

export type ParseOptionsResult = SharedParseOptionsResult<SeedPerfOptions>

export function parseSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult {
  return parseSharedSeedPerfOptions(argv, CUSTOMERS_PERF_OPTIONS_CONFIG, { now, cwd })
}
