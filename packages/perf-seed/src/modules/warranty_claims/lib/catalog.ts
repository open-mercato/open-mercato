import {
  buildManifestBase,
  createRng,
  formatAnchorDate,
  type LinkedReferenceSummary,
  type PerfManifestBase,
  type Rng,
} from '@open-mercato/shared/lib/perfSeed'
import { CLAIM_STATUSES, CLAIM_TYPES } from '@open-mercato/core/modules/warranty_claims/data/validators'
import {
  idNamespace,
  planPrimaryClaim,
  registrationIdForIndex,
  registrationSerialForIndex,
  troubleshootingGuideIdForKey,
  vendorPolicyIdForKey,
} from './generator'
import { NO_MATCH_TERMS } from './profile'
import type {
  ClaimBucket,
  DictionaryCodeRefs,
  GeneratorContext,
  ManifestCounts,
} from './types'
import { WARRANTY_CLAIMS_PERF_SUITE } from './types'

export type UniqueSearchTerm = {
  term: string
  claimId: string
  expected: number
}

export type WarrantyClaimsPerfManifest = PerfManifestBase<ManifestCounts>

export type WarrantyClaimsPerfCatalog = {
  version: 1
  suite: typeof WARRANTY_CLAIMS_PERF_SUITE
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  linkedMode: 'synthetic' | 'linked'
  claims: Record<ClaimBucket, string[]> & {
    hot: string[]
    recent: string[]
    byStatus: Record<string, string[]>
    byType: Record<string, string[]>
    numbers: string[]
  }
  vendorRecoveryClaims: {
    ids: string[]
    numbers: string[]
  }
  registrations: {
    ids: string[]
    serialNumbers: string[]
  }
  vendorPolicies: {
    ids: string[]
    vendorNames: string[]
  }
  troubleshootingGuides: {
    ids: string[]
    titles: string[]
  }
  owners: string[]
  dictionaries: DictionaryCodeRefs
  linkedReferences?: Record<string, LinkedReferenceSummary>
  searchTerms: {
    unique: UniqueSearchTerm[]
    prefix: string[]
    common: string[]
    noMatch: string[]
  }
}

const UNIQUE_TERM_LIMIT = 50
const NUMBER_SAMPLE_LIMIT = 500
const RECENT_SAMPLE_LIMIT = 200
const HOT_SAMPLE_LIMIT = 100

type Reservoir<T> = {
  add: (value: T) => void
  values: T[]
}

function createReservoir<T>(cap: number, rng: Rng): Reservoir<T> {
  const values: T[] = []
  let seen = 0
  return {
    values,
    add(value: T) {
      if (cap <= 0) return
      seen += 1
      if (values.length < cap) {
        values.push(value)
        return
      }
      const slot = rng.int(0, seen - 1)
      if (slot < cap) values[slot] = value
    },
  }
}

export function buildManifest(
  ctx: GeneratorContext,
  counts: ManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
): WarrantyClaimsPerfManifest {
  return buildManifestBase({
    suite: WARRANTY_CLAIMS_PERF_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale,
    scope: ctx.scope,
    counts,
    linkedReferences: ctx.linked.mode === 'linked' ? ctx.linked.summaries : undefined,
    extraChecksumInputs: {
      linkedMode: ctx.linked.mode,
      linkedFingerprint: ctx.linked.fingerprint,
    },
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt,
  })
}

export function buildCatalog(ctx: GeneratorContext): WarrantyClaimsPerfCatalog {
  const ns = idNamespace(ctx)
  const cap = ctx.profile.catalogArrayCap
  const rng = createRng(`${ns}|catalog`)

  const buckets: Record<ClaimBucket, Reservoir<string>> = {
    light: createReservoir<string>(cap, rng),
    medium: createReservoir<string>(cap, rng),
    heavy: createReservoir<string>(cap, rng),
  }

  const byStatus: Record<string, Reservoir<string>> = {}
  for (const status of CLAIM_STATUSES) {
    byStatus[status] = createReservoir<string>(cap, rng)
  }

  const byType: Record<string, Reservoir<string>> = {}
  for (const claimType of CLAIM_TYPES) {
    byType[claimType] = createReservoir<string>(cap, rng)
  }

  const numbers = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)
  const recoveryIds = createReservoir<string>(cap, rng)
  const recoveryNumbers = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)
  const uniqueTerms: UniqueSearchTerm[] = []
  const recentCandidates: Array<{ id: string; timeMs: number }> = []
  const hot: string[] = []

  for (let index = 0; index < ctx.primaryClaimCount; index += 1) {
    const plan = planPrimaryClaim(ctx, index)
    buckets[plan.bucket].add(plan.id)
    byStatus[plan.status].add(plan.id)
    byType[plan.claimType].add(plan.id)
    numbers.add(plan.claimNumber)

    if (hot.length < HOT_SAMPLE_LIMIT) {
      hot.push(plan.id)
    }
    if (uniqueTerms.length < UNIQUE_TERM_LIMIT) {
      uniqueTerms.push({
        term: plan.claimNumber,
        claimId: plan.id,
        expected: 1,
      })
    }
    if (recentCandidates.length < RECENT_SAMPLE_LIMIT * 4) {
      recentCandidates.push({ id: plan.id, timeMs: plan.createdAt.getTime() })
    }

    if (plan.hasVendorRecovery && plan.recoveryClaimId && plan.recoveryClaimNumber && plan.recoveryStatus) {
      byStatus[plan.recoveryStatus].add(plan.recoveryClaimId)
      byType.vendor_recovery.add(plan.recoveryClaimId)
      recoveryIds.add(plan.recoveryClaimId)
      recoveryNumbers.add(plan.recoveryClaimNumber)
      numbers.add(plan.recoveryClaimNumber)
    }
  }

  recentCandidates.sort((left, right) => right.timeMs - left.timeMs)
  const recent = recentCandidates.slice(0, RECENT_SAMPLE_LIMIT).map((entry) => entry.id)

  const regIds = createReservoir<string>(cap, rng)
  const regSerials = createReservoir<string>(cap, rng)
  for (let index = 0; index < ctx.registrationCount; index += 1) {
    regIds.add(registrationIdForIndex(ctx, index))
    regSerials.add(registrationSerialForIndex(ns, index))
  }

  const vendorPolicyIds = ctx.profile.vendorPolicies.map((spec) => vendorPolicyIdForKey(ctx, spec.key))
  const vendorPolicyNames = ctx.profile.vendorPolicies.map((spec) => spec.vendorName)
  const guideIds = ctx.profile.troubleshootingGuides.map((spec) => troubleshootingGuideIdForKey(ctx, spec.key))
  const guideTitles = ctx.profile.troubleshootingGuides.map((spec) => spec.title)

  const byStatusPlain: Record<string, string[]> = {}
  for (const status of CLAIM_STATUSES) {
    byStatusPlain[status] = byStatus[status].values
  }
  const byTypePlain: Record<string, string[]> = {}
  for (const claimType of CLAIM_TYPES) {
    byTypePlain[claimType] = byType[claimType].values
  }

  const linkedSkus =
    ctx.linked.mode === 'linked'
      ? Array.from(
          new Set(
            ctx.linked.orders
              .flatMap((order) => order.lines.map((line) => line.sku))
              .filter((sku): sku is string => typeof sku === 'string' && sku.trim().length > 0),
          ),
        )
      : []
  const activeSkus =
    linkedSkus.length > 0
      ? linkedSkus.slice(0, 4)
      : ctx.profile.products.slice(0, 4).map((spec) => spec.sku)

  const commonTerms = Array.from(
    new Set([
      ...ctx.profile.vendorPolicies.slice(0, 4).map((spec) => spec.vendorName),
      ...activeSkus,
      'warranty',
      'return',
    ]),
  )

  const skuPrefixes = Array.from(
    new Set(
      activeSkus
        .slice(0, 2)
        .map((sku) => {
          const parts = sku.split('-')
          return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : sku.slice(0, Math.max(3, Math.min(7, sku.length)))
        })
        .filter((prefix) => prefix.length > 0),
    ),
  )

  const prefixTerms = Array.from(
    new Set([
      ...(byType.warranty.values.length > 0 ? ['WTY-PERF-0000'] : []),
      ...(byType.return.values.length > 0 ? ['RMA-PERF-0000'] : []),
      ...(byType.core_return.values.length > 0 ? ['COR-PERF-0000'] : []),
      ...(recoveryIds.values.length > 0 ? ['VRC-PERF-0000'] : []),
      ...skuPrefixes,
    ]),
  )

  return {
    version: 1,
    suite: WARRANTY_CLAIMS_PERF_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    linkedMode: ctx.linked.mode,
    claims: {
      light: buckets.light.values,
      medium: buckets.medium.values,
      heavy: buckets.heavy.values,
      hot,
      recent,
      byStatus: byStatusPlain,
      byType: byTypePlain,
      numbers: numbers.values,
    },
    vendorRecoveryClaims: {
      ids: recoveryIds.values,
      numbers: recoveryNumbers.values,
    },
    registrations: {
      ids: regIds.values,
      serialNumbers: regSerials.values,
    },
    vendorPolicies: {
      ids: vendorPolicyIds,
      vendorNames: vendorPolicyNames,
    },
    troubleshootingGuides: {
      ids: guideIds,
      titles: guideTitles,
    },
    owners: [...ctx.refs.owners],
    dictionaries: {
      faultCodes: [...ctx.refs.dictionaries.faultCodes],
      reasonCodes: [...ctx.refs.dictionaries.reasonCodes],
      rejectionReasonCodes: [...ctx.refs.dictionaries.rejectionReasonCodes],
    },
    ...(ctx.linked.mode === 'linked' ? { linkedReferences: ctx.linked.summaries } : {}),
    searchTerms: {
      unique: uniqueTerms,
      prefix: prefixTerms,
      common: commonTerms,
      noMatch: [...NO_MATCH_TERMS],
    },
  }
}
