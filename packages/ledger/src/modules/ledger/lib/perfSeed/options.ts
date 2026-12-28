import path from 'node:path'
import { z } from 'zod'
import {
  formatSeedPerfUsage,
  parseSeedPerfOptions,
  type BaseSeedPerfOptions,
  type ParseOptionsResult,
  type ParseSeedPerfContext,
  type SeedPerfOptionsConfig,
} from '@open-mercato/shared/lib/perfSeed'
import { LEDGER_PROFILE_IDS, LEDGER_SUITE, type LedgerProfileId } from './types'

const ledgerExtraSchema = z.object({
  'sales-catalog': z.string().min(1).optional(),
})

export const LEDGER_SEED_PERF_OPTIONS_CONFIG: SeedPerfOptionsConfig<
  LedgerProfileId,
  typeof ledgerExtraSchema.shape
> = {
  moduleName: LEDGER_SUITE,
  profiles: LEDGER_PROFILE_IDS,
  defaultProfile: 'perf-v1',
  requireOwnersFile: false,
  extraSchema: ledgerExtraSchema,
  extraAliases: {
    'sales-catalog': ['salesCatalog'],
  },
  extraUsageFlags: ['[--sales-catalog <path>]'],
}

export const LEDGER_SEED_PERF_USAGE = formatSeedPerfUsage(LEDGER_SEED_PERF_OPTIONS_CONFIG)

export type LedgerSeedPerfOptions = BaseSeedPerfOptions<LedgerProfileId> & {
  salesCatalog: string | null
}

export function parseLedgerSeedPerfOptions(
  argv: readonly string[],
  context: ParseSeedPerfContext = {},
): ParseOptionsResult<LedgerSeedPerfOptions> {
  const cwd = context.cwd ?? process.cwd()
  const parsed = parseSeedPerfOptions(argv, LEDGER_SEED_PERF_OPTIONS_CONFIG, context)
  if (!parsed.ok) return parsed

  const rawSalesCatalog = parsed.options['sales-catalog']
  const salesCatalog = rawSalesCatalog ? path.resolve(cwd, rawSalesCatalog) : null

  if (salesCatalog && !parsed.options.linkExisting) {
    return {
      ok: false,
      message: '--sales-catalog requires --link-existing',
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
      salesCatalog,
    },
  }
}
