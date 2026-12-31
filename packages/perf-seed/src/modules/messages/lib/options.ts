import {
  formatSeedPerfUsage,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  readOwnersFile,
  type BaseSeedPerfOptions,
  type ParseOptionsResult,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_PROFILE_IDS, type PerfProfileId } from './profile'

export const MESSAGES_SEED_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<PerfProfileId> = {
  moduleName: 'messages',
  profiles: PERF_PROFILE_IDS,
  defaultProfile: 'perf-v1',
  requireOwnersFile: false,
}

export const SEED_PERF_USAGE = formatSeedPerfUsage(MESSAGES_SEED_PERF_OPTIONS_CONFIG)
  .replace('mercato messages seed-perf', 'yarn perf:seed messages')
  .replace(' [--link-existing]', '')

export type SeedPerfOptions = BaseSeedPerfOptions<PerfProfileId>

export function parseSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult<SeedPerfOptions> {
  const parsed = parseSharedSeedPerfOptions(argv, MESSAGES_SEED_PERF_OPTIONS_CONFIG, { now, cwd })
  if (!parsed.ok) return parsed
  if (parsed.options.linkExisting) {
    return {
      ok: false,
      message: '--link-existing is not supported by messages seed-perf (standalone module)',
    }
  }
  return parsed
}

export { readOwnersFile }
