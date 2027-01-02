import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import { PERF_TIERS, type PerfTier } from './types'

export const DEFAULT_PERF_SEED = 42
export const DEFAULT_PERF_BATCH = 1000
export const MAX_PERF_BATCH = 20_000
export const MAX_PERF_SCALE = 100
export const MAX_PERF_SEED = 2_147_483_647

const ANCHOR_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/

export const booleanFlagSchema = z
  .union([z.string(), z.boolean()])
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return false
    if (typeof value === 'boolean') return value
    if (!value.trim()) return true
    const parsed = parseBooleanToken(value)
    if (parsed === null) {
      ctx.addIssue({ code: 'custom', message: `invalid boolean flag value: "${value}"` })
      return z.NEVER
    }
    return parsed
  })

export const numericOption = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === 'boolean' || (typeof value === 'string' && value.trim() === '') ? Number.NaN : value),
    schema,
  )

function tryParseAnchorDate(anchor: string, options: { utcHour?: number } = {}): Date | null {
  const match = ANCHOR_DATE_REGEX.exec(anchor)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utcHour = options.utcHour ?? 0
  const parsed = new Date(Date.UTC(year, month - 1, day, utcHour, 0, 0, 0))
  if (
    Number.isNaN(parsed.getTime())
    || parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    return null
  }
  return parsed
}

export function parseAnchorDate(anchor: string, options: { utcHour?: number } = {}): Date {
  if (!ANCHOR_DATE_REGEX.test(anchor)) {
    throw new Error(`[internal] perfSeed: invalid anchor date "${anchor}"`)
  }
  const parsed = tryParseAnchorDate(anchor, options)
  if (!parsed) {
    throw new Error(`[internal] perfSeed: invalid calendar date "${anchor}"`)
  }
  return parsed
}

export function formatAnchorDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export type BaseSeedPerfOptions<TProfile extends string = string> = {
  tenantId: string
  organizationId: string
  tier: PerfTier
  profile: TProfile
  seed: number
  anchor: string
  anchorProvided: boolean
  ownersFile: string | null
  batch: number
  resume: boolean
  outDir: string
  dryRun: boolean
  scale: number
  allowNonEmpty: boolean
  linkExisting: boolean
}

export type SeedPerfOptions<
  TProfile extends string = string,
  TExtra extends Record<string, unknown> = Record<string, never>,
> = BaseSeedPerfOptions<TProfile> & TExtra

export type ParseOptionsResult<TOptions> =
  | { ok: true; options: TOptions }
  | { ok: false; message: string }

export type SeedPerfOptionsConfig<
  TProfile extends string,
  TExtraShape extends z.ZodRawShape = Record<string, never>,
> = {
  moduleName: string
  profiles: readonly [TProfile, ...TProfile[]]
  defaultProfile?: TProfile
  requireOwnersFile?: boolean
  defaultSeed?: number
  defaultBatch?: number
  maxBatch?: number
  maxScale?: number
  defaultOutDir?: (tier: PerfTier) => string
  extraSchema?: z.ZodObject<TExtraShape>
  extraAliases?: Record<string, readonly string[]>
  extraUsageFlags?: readonly string[]
}

export type ParseSeedPerfContext = {
  now?: Date
  cwd?: string
}

const STANDARD_ALIASES: Record<string, readonly string[]> = {
  tenant: ['tenantId'],
  org: ['organizationId', 'orgId'],
  'out-dir': ['outDir'],
  'owners-file': ['ownersFile'],
  'dry-run': ['dryRun'],
  'allow-non-empty': ['allowNonEmpty'],
  'link-existing': ['linkExisting'],
}

export function formatSeedPerfUsage<
  TProfile extends string,
  TExtraShape extends z.ZodRawShape = Record<string, never>,
>(config: SeedPerfOptionsConfig<TProfile, TExtraShape>): string {
  const ownersPart = config.requireOwnersFile ? '--owners-file <path>' : '[--owners-file <path>]'
  const profilesList = config.profiles.join('|')
  const extraPart = config.extraUsageFlags?.length ? ` ${config.extraUsageFlags.join(' ')}` : ''
  return [
    `Usage: yarn perf:seed ${config.moduleName} --tenant <uuid> --org <uuid> --tier XS|S|M|L ${ownersPart}`,
    `  [--profile ${profilesList}] [--out-dir <dir>] [--seed ${config.defaultSeed ?? DEFAULT_PERF_SEED}]`,
    `  [--anchor YYYY-MM-DD] [--batch ${config.defaultBatch ?? DEFAULT_PERF_BATCH}] [--resume]`,
    `  [--scale <float>] [--dry-run] [--allow-non-empty] [--link-existing]${extraPart}`,
  ].join('\n')
}

function isValidCalendarDate(anchor: string): boolean {
  return tryParseAnchorDate(anchor) !== null
}

export function parseSeedPerfOptions<
  TProfile extends string,
  TExtraShape extends z.ZodRawShape = Record<string, never>,
>(
  argv: readonly string[],
  config: SeedPerfOptionsConfig<TProfile, TExtraShape>,
  context: ParseSeedPerfContext = {},
): ParseOptionsResult<
  SeedPerfOptions<
    TProfile,
    [keyof TExtraShape] extends [never] ? Record<string, never> : z.infer<z.ZodObject<TExtraShape>>
  >
> {
  const now = context.now ?? new Date()
  const cwd = context.cwd ?? process.cwd()
  const raw = parseModuleCliOptions(argv, {
    flagValue: true,
    skipEmptyKeys: true,
    consumeEmptyValues: true,
    advancePastValue: false,
  })

  const normalized: Record<string, string | boolean> = { ...raw }
  const applyAliases = (aliases: Record<string, readonly string[]>) => {
    for (const [canonical, candidates] of Object.entries(aliases)) {
      if (normalized[canonical] !== undefined) continue
      for (const candidate of candidates) {
        if (raw[candidate] !== undefined) {
          normalized[canonical] = raw[candidate]
          break
        }
      }
    }
  }
  applyAliases(STANDARD_ALIASES)
  if (config.extraAliases) applyAliases(config.extraAliases)

  const defaultProfile = config.defaultProfile ?? config.profiles[0]
  const defaultSeed = config.defaultSeed ?? DEFAULT_PERF_SEED
  const defaultBatch = config.defaultBatch ?? DEFAULT_PERF_BATCH
  const maxBatch = config.maxBatch ?? MAX_PERF_BATCH
  const maxScale = config.maxScale ?? MAX_PERF_SCALE

  const baseSchema = z
    .object({
      tenant: z.string().uuid(),
      org: z.string().uuid(),
      tier: z.enum(PERF_TIERS),
      profile: z.enum(config.profiles).default(defaultProfile),
      seed: numericOption(z.coerce.number().int().min(0).max(MAX_PERF_SEED)).default(defaultSeed),
      anchor: z.string().regex(ANCHOR_DATE_REGEX).optional(),
      'owners-file': z.string().min(1).optional(),
      batch: numericOption(z.coerce.number().int().min(1).max(maxBatch)).default(defaultBatch),
      resume: booleanFlagSchema,
      'out-dir': z.string().min(1).optional(),
      'dry-run': booleanFlagSchema,
      scale: numericOption(z.coerce.number().positive().max(maxScale)).default(1),
      'allow-non-empty': booleanFlagSchema,
      'link-existing': booleanFlagSchema,
    })
    .superRefine((value, ctx) => {
      if (value.anchor !== undefined && !isValidCalendarDate(value.anchor)) {
        ctx.addIssue({
          code: 'custom',
          path: ['anchor'],
          message: `invalid calendar date: "${value.anchor}"`,
        })
      }
      if (config.requireOwnersFile && !value['dry-run'] && !value['owners-file']) {
        ctx.addIssue({
          code: 'custom',
          path: ['owners-file'],
          message: '--owners-file is required unless --dry-run is set',
        })
      }
    })

  const parsedBase = baseSchema.safeParse(normalized)
  if (!parsedBase.success) {
    const message = parsedBase.error.issues
      .map((issue) => `--${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
    return { ok: false, message }
  }

  let extraValues: Record<string, unknown> = {}
  if (config.extraSchema) {
    const parsedExtra = config.extraSchema.safeParse(normalized)
    if (!parsedExtra.success) {
      const message = parsedExtra.error.issues
        .map((issue) => `--${issue.path.join('.')}: ${issue.message}`)
        .join('; ')
      return { ok: false, message }
    }
    extraValues = parsedExtra.data as Record<string, unknown>
  }

  const value = parsedBase.data
  const defaultOutDir = config.defaultOutDir
    ? config.defaultOutDir(value.tier)
    : path.join('.mercato', 'perf-seed', config.moduleName, value.tier)

  const baseOptions: BaseSeedPerfOptions<TProfile> = {
    tenantId: value.tenant.toLowerCase(),
    organizationId: value.org.toLowerCase(),
    tier: value.tier,
    profile: value.profile as TProfile,
    seed: value.seed,
    anchor: value.anchor ?? formatAnchorDate(now),
    anchorProvided: value.anchor !== undefined,
    ownersFile: value['owners-file'] ? path.resolve(cwd, value['owners-file']) : null,
    batch: value.batch,
    resume: value.resume,
    outDir: path.resolve(cwd, value['out-dir'] ?? defaultOutDir),
    dryRun: value['dry-run'],
    scale: value.scale,
    allowNonEmpty: value['allow-non-empty'],
    linkExisting: value['link-existing'],
  }

  return {
    ok: true,
    options: { ...extraValues, ...baseOptions } as SeedPerfOptions<
      TProfile,
      [keyof TExtraShape] extends [never] ? Record<string, never> : z.infer<z.ZodObject<TExtraShape>>
    >,
  }
}

const ownersFileSchema = z.object({
  owners: z
    .array(
      z.object({
        userId: z.string().uuid(),
        staffMemberId: z.string().nullable().optional(),
      }),
    )
    .min(1),
})

export async function readOwnersFile(filePath: string): Promise<string[]> {
  const raw = await fs.readFile(filePath, 'utf8')
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`[internal] perfSeed: invalid JSON in owners file ${filePath}: ${detail}`)
  }
  const parsed = ownersFileSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new Error(
      `[internal] perfSeed: invalid owners file ${filePath}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    )
  }
  return Array.from(new Set(parsed.data.owners.map((owner) => owner.userId.toLowerCase())))
}
