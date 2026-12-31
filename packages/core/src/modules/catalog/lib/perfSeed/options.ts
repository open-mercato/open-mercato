import {
  formatSeedPerfUsage,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  type ParseOptionsResult as SharedParseOptionsResult,
  type SeedPerfOptions as SharedSeedPerfOptions,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_PROFILE_IDS, RETIRED_PERF_PROFILE_IDS, type PerfProfileId } from './profile'

export const CATALOG_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<PerfProfileId> = {
  moduleName: 'catalog',
  profiles: PERF_PROFILE_IDS,
  defaultProfile: 'perf-v2',
  requireOwnersFile: false,
}

export const SEED_PERF_USAGE = formatSeedPerfUsage(CATALOG_PERF_OPTIONS_CONFIG)

export type SeedPerfOptions = SharedSeedPerfOptions<PerfProfileId>
export type ParseOptionsResult = SharedParseOptionsResult<SeedPerfOptions>

function readRequestedProfileToken(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--profile') {
      return argv[index + 1] ?? null
    }
    if (token.startsWith('--profile=')) {
      return token.slice('--profile='.length)
    }
  }
  return null
}

export function parseSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult {
  const requestedProfile = readRequestedProfileToken(argv)
  if (requestedProfile && (RETIRED_PERF_PROFILE_IDS as readonly string[]).includes(requestedProfile)) {
    return {
      ok: false,
      message: `profile "${requestedProfile}" was retired when catalog seed-perf migrated to @open-mercato/shared/lib/perfSeed; target a clean tenant/organization and fresh --out-dir and run with --profile perf-v2.`,
    }
  }
  return parseSharedSeedPerfOptions(argv, CATALOG_PERF_OPTIONS_CONFIG, { now, cwd })
}
