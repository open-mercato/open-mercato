import path from 'node:path'
import { z } from 'zod'
import {
  formatAnchorDate,
  formatSeedPerfUsage,
  parseAnchorDate,
  parseSeedPerfOptions,
  readOwnersFile,
  type BaseSeedPerfOptions,
  type ParseOptionsResult,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'

export { formatAnchorDate, parseAnchorDate, readOwnersFile }

export const WMS_PERF_PROFILES = ['perf-v1'] as const
export type WmsPerfProfileId = (typeof WMS_PERF_PROFILES)[number]

const wmsExtraSchema = z.object({
  'catalog-catalog': z.string().min(1).optional(),
  'sales-catalog': z.string().min(1).optional(),
  'customers-catalog': z.string().min(1).optional(),
})

export const WMS_SEED_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<WmsPerfProfileId, typeof wmsExtraSchema.shape> = {
  moduleName: 'wms',
  profiles: WMS_PERF_PROFILES,
  defaultProfile: 'perf-v1',
  requireOwnersFile: false,
  extraSchema: wmsExtraSchema,
  extraAliases: {
    'catalog-catalog': ['catalogCatalog'],
    'sales-catalog': ['salesCatalog'],
    'customers-catalog': ['customersCatalog'],
  },
  extraUsageFlags: [
    '[--catalog-catalog <path>]',
    '[--sales-catalog <path>]',
    '[--customers-catalog <path>]',
  ],
}

export const WMS_SEED_PERF_USAGE = formatSeedPerfUsage(WMS_SEED_PERF_OPTIONS_CONFIG)

export type WmsSeedPerfOptions = BaseSeedPerfOptions<WmsPerfProfileId> & {
  catalogCatalog: string | null
  salesCatalog: string | null
  customersCatalog: string | null
}

export function parseWmsSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult<WmsSeedPerfOptions> {
  const parsed = parseSeedPerfOptions(argv, WMS_SEED_PERF_OPTIONS_CONFIG, { now, cwd })
  if (!parsed.ok) return parsed

  const raw = parsed.options
  const rawCatalog = raw['catalog-catalog']
  const rawSales = raw['sales-catalog']
  const rawCustomers = raw['customers-catalog']

  if (!raw.linkExisting && (rawCatalog || rawSales || rawCustomers)) {
    return {
      ok: false,
      message: '--catalog-catalog, --sales-catalog, and --customers-catalog require --link-existing',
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
      catalogCatalog: rawCatalog ? path.resolve(cwd, rawCatalog) : null,
      salesCatalog: rawSales ? path.resolve(cwd, rawSales) : null,
      customersCatalog: rawCustomers ? path.resolve(cwd, rawCustomers) : null,
    },
  }
}
