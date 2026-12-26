import {
  formatSeedPerfUsage,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  type ParseOptionsResult as SharedParseOptionsResult,
  type SeedPerfOptions as SharedSeedPerfOptions,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_PROFILE_IDS, type PerfProfileId } from './profile'

export const CATALOG_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<PerfProfileId> = {
  moduleName: 'catalog',
  profiles: PERF_PROFILE_IDS,
  defaultProfile: 'perf-v1',
  requireOwnersFile: false,
}

export const SEED_PERF_USAGE = formatSeedPerfUsage(CATALOG_PERF_OPTIONS_CONFIG)

export type SeedPerfOptions = SharedSeedPerfOptions<PerfProfileId>
export type ParseOptionsResult = SharedParseOptionsResult<SeedPerfOptions>

export function parseSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult {
  return parseSharedSeedPerfOptions(argv, CATALOG_PERF_OPTIONS_CONFIG, { now, cwd })
}
