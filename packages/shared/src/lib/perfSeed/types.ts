import type { Kysely } from 'kysely'

export type SqlValue = string | number | boolean | Date | null
export type SqlRow = Record<string, SqlValue>

export type PerfSeedDatabase = Record<string, Record<string, SqlValue>>
export type PerfSeedDb = Kysely<PerfSeedDatabase>

export type SeedScope = {
  tenantId: string
  organizationId: string
}

export const PERF_TIERS = ['XS', 'S', 'M', 'L'] as const
export type PerfTier = (typeof PERF_TIERS)[number]

export type ScopeMode = 'org' | 'tenant'

export const SEED_PERF_EXIT = {
  ok: 0,
  usage: 2,
  verifyFailed: 3,
  resumable: 4,
} as const

export type SeedPerfExitCode = (typeof SEED_PERF_EXIT)[keyof typeof SEED_PERF_EXIT]

export type TableSchemaInfo = {
  columns: Map<string, Set<string>>
  jsonbColumns: Map<string, Set<string>>
  softDeleteTables: Set<string>
}

export type BatchRange = {
  start: number
  end: number
}

export type SeedIdentityBase = {
  suite: string
  profile: string
  tier: PerfTier
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
}

export type SeedStateFile<
  TIdentity extends SeedIdentityBase = SeedIdentityBase,
  TProgress extends Record<string, number> = Record<string, number>,
  TCounts extends Record<string, number> = Record<string, number>,
> = {
  version: 1
  identity: TIdentity
  progress: TProgress
  counts: TCounts
  baseline: TCounts
  inputsChecksum: string
  startedAt: string
  updatedAt: string
  insertFinishedAt: string | null
}

export type LinkedReferenceSummary = {
  source: 'database' | 'catalog'
  table?: string
  catalogPath?: string
  count: number
  fingerprint: string
}

export type LinkedReferencePool<TRow = Record<string, unknown>> = {
  key: string
  source: 'database' | 'catalog'
  table?: string
  catalogPath?: string
  ids: readonly string[]
  rows: readonly TRow[]
  count: number
  fingerprint: string
}

export type PerfManifestBase<TCounts extends Record<string, number> = Record<string, number>> = {
  version: 1
  suite: string
  profile: string
  tier: PerfTier
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  checksum: string
  counts: TCounts
  linkedReferences?: Record<string, LinkedReferenceSummary>
  startedAt: string
  finishedAt: string
  durationMs: number
}

export type CustomFieldDraft = {
  entityId: string
  recordId: string
  fieldKey: string
  value: string | number | boolean
}

export type CustomFieldDefInfo = {
  kind: string
  encrypted: boolean
}

export type CustomFieldDefIndex = Map<string, Map<string, CustomFieldDefInfo>>

export type CustomFieldValueColumn =
  | 'value_text'
  | 'value_multiline'
  | 'value_int'
  | 'value_float'
  | 'value_bool'
