import path from 'node:path'
import { z } from 'zod'
import {
  formatAnchorDate,
  formatSeedPerfUsage,
  parseAnchorDate,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  readOwnersFile,
  type BaseSeedPerfOptions,
  type ParseOptionsResult,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_PROFILE_IDS, type PerfProfileId } from './profile'

export { formatAnchorDate, parseAnchorDate, readOwnersFile, type ParseOptionsResult }

const salesExtraSchema = z.object({
  'customers-catalog': z.string().min(1).optional(),
  'catalog-catalog': z.string().min(1).optional(),
})

export const SALES_SEED_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<PerfProfileId, typeof salesExtraSchema.shape> = {
  moduleName: 'sales',
  profiles: PERF_PROFILE_IDS,
  defaultProfile: 'perf-v1',
  requireOwnersFile: false,
  extraSchema: salesExtraSchema,
  extraAliases: {
    'customers-catalog': ['customersCatalog'],
    'catalog-catalog': ['catalogCatalog'],
  },
  extraUsageFlags: [
    '[--customers-catalog <path>]',
    '[--catalog-catalog <path>]',
  ],
}

export const SEED_PERF_USAGE = formatSeedPerfUsage(SALES_SEED_PERF_OPTIONS_CONFIG)

export type SeedPerfOptions = BaseSeedPerfOptions<PerfProfileId> & {
  customersCatalog: string | null
  catalogCatalog: string | null
}

export function parseSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult<SeedPerfOptions> {
  const parsed = parseSharedSeedPerfOptions(argv, SALES_SEED_PERF_OPTIONS_CONFIG, { now, cwd })
  if (!parsed.ok) return parsed

  const raw = parsed.options
  const rawCustomers = raw['customers-catalog']
  const rawCatalog = raw['catalog-catalog']

  if (!raw.linkExisting && (rawCustomers || rawCatalog)) {
    return {
      ok: false,
      message: '--customers-catalog and --catalog-catalog require --link-existing',
    }
  }

  return {
    ok: true,
    options: {
      tenantId: raw.tenantId,
      organizationId: raw.organizationId,
      tier: raw.tier,
      profile: raw.profile,
      seed: raw.seed,
      anchor: raw.anchor,
      anchorProvided: raw.anchorProvided,
      ownersFile: raw.ownersFile,
      batch: raw.batch,
      resume: raw.resume,
      outDir: raw.outDir,
      dryRun: raw.dryRun,
      scale: raw.scale,
      allowNonEmpty: raw.allowNonEmpty,
      linkExisting: raw.linkExisting,
      customersCatalog: rawCustomers ? path.resolve(cwd, rawCustomers) : null,
      catalogCatalog: rawCatalog ? path.resolve(cwd, rawCatalog) : null,
    },
  }
}
