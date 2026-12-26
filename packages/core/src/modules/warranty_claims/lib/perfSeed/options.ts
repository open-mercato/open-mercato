import path from 'node:path'
import { z } from 'zod'
import {
  formatSeedPerfUsage,
  parseSeedPerfOptions as parseSharedSeedPerfOptions,
  readOwnersFile,
  type BaseSeedPerfOptions,
  type ParseOptionsResult,
} from '@open-mercato/shared/lib/perfSeed'
import {
  WARRANTY_CLAIMS_PERF_PROFILES,
  WARRANTY_CLAIMS_PERF_SUITE,
  type WarrantyClaimsPerfProfileId,
} from './types'

export { readOwnersFile }

const extraOptionsSchema = z.object({
  'sales-catalog': z.string().min(1).optional(),
  'customers-catalog': z.string().min(1).optional(),
})

const OPTIONS_CONFIG = {
  moduleName: WARRANTY_CLAIMS_PERF_SUITE,
  profiles: WARRANTY_CLAIMS_PERF_PROFILES,
  defaultProfile: 'perf-v1' as const,
  requireOwnersFile: false,
  extraSchema: extraOptionsSchema,
  extraAliases: {
    'sales-catalog': ['salesCatalog'],
    'customers-catalog': ['customersCatalog'],
  },
  extraUsageFlags: [
    '[--sales-catalog <path>]',
    '[--customers-catalog <path>]',
  ],
}

export const SEED_PERF_USAGE = formatSeedPerfUsage(OPTIONS_CONFIG)

export type WarrantyClaimsSeedPerfOptions = BaseSeedPerfOptions<WarrantyClaimsPerfProfileId> & {
  salesCatalog: string | null
  customersCatalog: string | null
}

export function parseSeedPerfOptions(
  argv: readonly string[],
  now: Date = new Date(),
  cwd: string = process.cwd(),
): ParseOptionsResult<WarrantyClaimsSeedPerfOptions> {
  const parsed = parseSharedSeedPerfOptions(argv, OPTIONS_CONFIG, { now, cwd })
  if (!parsed.ok) return parsed

  const rawSalesCatalog = parsed.options['sales-catalog']
  const rawCustomersCatalog = parsed.options['customers-catalog']
  if (!parsed.options.linkExisting && (rawSalesCatalog || rawCustomersCatalog)) {
    return {
      ok: false,
      message: '--sales-catalog and --customers-catalog require --link-existing',
    }
  }

  return {
    ok: true,
    options: {
      tenantId: parsed.options.tenantId,
      organizationId: parsed.options.organizationId,
      tier: parsed.options.tier,
      profile: parsed.options.profile,
      seed: parsed.options.seed,
      anchor: parsed.options.anchor,
      anchorProvided: parsed.options.anchorProvided,
      ownersFile: parsed.options.ownersFile,
      batch: parsed.options.batch,
      resume: parsed.options.resume,
      outDir: parsed.options.outDir,
      dryRun: parsed.options.dryRun,
      scale: parsed.options.scale,
      allowNonEmpty: parsed.options.allowNonEmpty,
      linkExisting: parsed.options.linkExisting,
      salesCatalog: rawSalesCatalog ? path.resolve(cwd, rawSalesCatalog) : null,
      customersCatalog: rawCustomersCatalog ? path.resolve(cwd, rawCustomersCatalog) : null,
    },
  }
}
