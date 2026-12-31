import {
  formatSeedPerfUsage,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  type BaseSeedPerfOptions,
  type ParseOptionsResult,
  type ParseSeedPerfContext,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { STAFF_PERF_PROFILES, STAFF_PERF_SUITE, type StaffPerfProfileId } from './profile'

export type StaffSeedPerfOptions = BaseSeedPerfOptions<StaffPerfProfileId>

export const STAFF_SEED_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<StaffPerfProfileId> = {
  moduleName: STAFF_PERF_SUITE,
  profiles: STAFF_PERF_PROFILES,
  defaultProfile: 'perf-v1',
  requireOwnersFile: false,
}

export const STAFF_SEED_PERF_USAGE = formatSeedPerfUsage(STAFF_SEED_PERF_OPTIONS_CONFIG).replace(' [--link-existing]', '')

export function parseStaffSeedPerfOptions(
  argv: readonly string[],
  context: ParseSeedPerfContext = {},
): ParseOptionsResult<StaffSeedPerfOptions> {
  const parsed = parseSharedSeedPerfOptions(argv, STAFF_SEED_PERF_OPTIONS_CONFIG, context)
  if (!parsed.ok) return parsed
  if (parsed.options.linkExisting) {
    return {
      ok: false,
      message: '--link-existing is not supported by staff seed-perf (standalone module)',
    }
  }
  return parsed
}
