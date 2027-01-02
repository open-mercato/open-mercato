import type { User } from '@open-mercato/core/modules/auth/data/entities'
import { capturePasswordSessionProof, type PasswordSessionProof } from '@open-mercato/core/modules/auth/lib/sessionEligibility'

/**
 * Fixed number of password verifications executed on every unhinted staff
 * sign-in attempt (0, 1, or multiple matching rows). Keeping the verification
 * count constant prevents timing from revealing how many tenants hold an email
 * address while still letting a legitimate user sign in across colliding rows
 * in other tenants (#2242, #14643).
 */
export const MAX_UNHINTED_STAFF_PASSWORD_CHECKS = 5

/**
 * Maximum number of active staff accounts issued a password reset per unhinted
 * reset request. Bounds outbound mail fan-out when the same address appears in
 * many tenants while keeping the oldest account(s) reachable.
 */
export const MAX_UNHINTED_STAFF_RESET_TARGETS = 5

/**
 * Batch size for bulk tenant-activity resolution during unhinted login/reset
 * classification so many colliding tenants resolve in a single indexed `$in`
 * query instead of serialized per-tenant lookups.
 */
export const MAX_UNHINTED_STAFF_TENANT_LOOKUP_BATCH_SIZE = 200

/**
 * Hard cap on distinct tenant IDs classified per unhinted login/reset request
 * when bulk resolution is available (at most 5 indexed `$in` batches of 200).
 */
export const MAX_UNHINTED_STAFF_TENANT_CLASSIFICATION_LOOKUPS = 1000

/**
 * Hard cap on distinct tenant IDs classified when only single-tenant
 * `isTenantActive` is supplied without bulk `resolveActiveTenantIds`.
 */
export const MAX_UNHINTED_STAFF_SERIAL_TENANT_LOOKUPS = 25

export type StaffLoginFailureReason =
  | 'account_deactivated'
  | 'tenant_unavailable'
  | 'invalid_password'
  | 'invalid_credentials'

export type StaffLoginCandidateUser = Pick<
  User,
  'id' | 'email' | 'passwordHash' | 'tenantId' | 'organizationId' | 'isConfirmed' | 'kind' | 'createdAt'
>

export type StaffLoginResolution<TUser extends StaffLoginCandidateUser> =
  | { ok: true; user: TUser; proof: PasswordSessionProof }
  | { ok: false; auditUser: TUser | null; reason: StaffLoginFailureReason }

function normalizePositiveCap(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

export function isInteractiveStaffUser(user: Pick<User, 'kind'>): boolean {
  return user.kind !== 'agent' && user.kind !== 'service'
}

export function isConfirmedStaffUser(user: Pick<User, 'isConfirmed'>): boolean {
  return user.isConfirmed !== false
}

export function hasStaffLocalPassword(user: Pick<User, 'passwordHash'>): boolean {
  return typeof user.passwordHash === 'string' && user.passwordHash.trim().length > 0
}

/**
 * Eligible candidates for unhinted password sign-in must be interactive human
 * staff users who are active (`isConfirmed !== false`) and actually hold a
 * local password hash. Passwordless rows (open invitations, SCIM users) and
 * deactivated rows (including SCIM-deleted users) must not consume check slots
 * or block an active user in another tenant.
 */
export function isEligibleStaffPasswordLoginCandidate(
  user: Pick<User, 'kind' | 'isConfirmed' | 'passwordHash'>,
): boolean {
  return isInteractiveStaffUser(user) && isConfirmedStaffUser(user) && hasStaffLocalPassword(user)
}

/**
 * Eligible targets for staff password reset must be interactive human staff
 * users who are not switched off (`isConfirmed !== false`).
 */
export function isEligibleStaffResetTarget(
  user: Pick<User, 'kind' | 'isConfirmed'>,
): boolean {
  return isInteractiveStaffUser(user) && isConfirmedStaffUser(user)
}

function getCreatedAtMillis(user: Pick<User, 'createdAt'>): number | null {
  if (user.createdAt == null) return null
  const ms = user.createdAt instanceof Date
    ? user.createdAt.getTime()
    : new Date(user.createdAt as unknown as string | number).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Deterministic oldest-first ordering (`createdAt ASC, id ASC`) so colliding
 * rows created later in another tenant cannot evict an existing account from
 * the bounded candidate window. Preserves input order when `createdAt` is
 * omitted (e.g. partial unit-test fixtures).
 */
export function sortStaffUsersOldestFirst<T extends Pick<User, 'id' | 'createdAt'>>(
  users: readonly T[],
): T[] {
  return users
    .map((user, index) => ({ user, index, createdAtMs: getCreatedAtMillis(user) }))
    .sort((a, b) => {
      if (a.createdAtMs !== null && b.createdAtMs !== null && a.createdAtMs !== b.createdAtMs) {
        return a.createdAtMs - b.createdAtMs
      }
      if (a.createdAtMs !== null && b.createdAtMs === null) return -1
      if (a.createdAtMs === null && b.createdAtMs !== null) return 1
      if (a.createdAtMs !== null && b.createdAtMs !== null) {
        const idA = String(a.user.id)
        const idB = String(b.user.id)
        if (idA !== idB) return idA < idB ? -1 : 1
      }
      return a.index - b.index
    })
    .map((entry) => entry.user)
}

function deduplicateUsersById<T extends Pick<User, 'id'>>(users: readonly T[]): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const user of users) {
    const key = String(user.id)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(user)
  }
  return unique
}

/**
 * Classifies staff candidates into active-tenant and inactive-tenant groups
 * while bounding database lookups. When `resolveActiveTenantIds` is provided,
 * distinct tenant IDs are resolved in bulk `$in` batches (stopping early once
 * `targetActiveCount` active candidates are found, and capped at
 * `maxDistinctTenantLookups` total distinct tenant IDs). When only single-row
 * `isTenantActive` is provided, serial lookups are capped at
 * `MAX_UNHINTED_STAFF_SERIAL_TENANT_LOOKUPS` (unless overridden).
 */
export async function classifyStaffCandidatesByTenantActivity<
  TUser extends Pick<User, 'tenantId'>,
>(params: {
  candidates: readonly TUser[]
  targetActiveCount: number
  isTenantActive: (tenantId: string | null | undefined) => Promise<boolean>
  resolveActiveTenantIds?: (tenantIds: readonly string[]) => Promise<ReadonlySet<string>>
  tenantActiveCache?: Map<string, boolean>
  batchSize?: number
  maxDistinctTenantLookups?: number
  onLookupError?: (error: unknown) => void
}): Promise<{ activeCandidates: TUser[]; inactiveCandidates: TUser[] }> {
  const targetCount = normalizePositiveCap(params.targetActiveCount, MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
  const tenantActiveCache = params.tenantActiveCache ?? new Map<string, boolean>()
  const failedTenantIds = new Set<string>()
  const activeCandidates: TUser[] = []
  const inactiveCandidates: TUser[] = []
  let nullTenantActive: boolean | undefined
  let lookupsUsed = 0

  const resolveNullTenantActive = async (): Promise<boolean> => {
    if (nullTenantActive !== undefined) return nullTenantActive
    try {
      nullTenantActive = await params.isTenantActive(null)
      return nullTenantActive
    } catch (error) {
      if (params.onLookupError) {
        nullTenantActive = false
        params.onLookupError(error)
        return false
      }
      throw error
    }
  }

  if (params.resolveActiveTenantIds) {
    const batchSize = normalizePositiveCap(params.batchSize, MAX_UNHINTED_STAFF_TENANT_LOOKUP_BATCH_SIZE)
    const maxLookups = normalizePositiveCap(
      params.maxDistinctTenantLookups,
      MAX_UNHINTED_STAFF_TENANT_CLASSIFICATION_LOOKUPS,
    )
    let cursor = 0
    while (cursor < params.candidates.length && activeCandidates.length < targetCount) {
      const slice: TUser[] = []
      const batchTenantIds: string[] = []
      const batchTenantSet = new Set<string>()
      let knownActiveInSlice = 0

      while (cursor < params.candidates.length) {
        if (activeCandidates.length + knownActiveInSlice >= targetCount) {
          break
        }
        const candidate = params.candidates[cursor]
        if (candidate.tenantId == null) {
          slice.push(candidate)
          if (nullTenantActive === true) knownActiveInSlice += 1
          cursor += 1
          continue
        }
        const key = String(candidate.tenantId).trim()
        if (key.length === 0 || failedTenantIds.has(key) || batchTenantSet.has(key)) {
          slice.push(candidate)
          cursor += 1
          continue
        }
        const cached = tenantActiveCache.get(key)
        if (cached !== undefined) {
          slice.push(candidate)
          if (cached) knownActiveInSlice += 1
          cursor += 1
          continue
        }
        if (lookupsUsed + batchTenantIds.length >= maxLookups) {
          break
        }
        if (batchTenantIds.length >= batchSize) {
          break
        }
        batchTenantSet.add(key)
        batchTenantIds.push(key)
        slice.push(candidate)
        cursor += 1
      }

      if (slice.length === 0) break

      if (batchTenantIds.length > 0) {
        lookupsUsed += batchTenantIds.length
        try {
          const activeSet = await params.resolveActiveTenantIds(batchTenantIds)
          for (const tenantId of batchTenantIds) {
            tenantActiveCache.set(tenantId, activeSet.has(tenantId))
          }
        } catch (error) {
          if (params.onLookupError) {
            params.onLookupError(error)
            for (const tenantId of batchTenantIds) failedTenantIds.add(tenantId)
          } else {
            throw error
          }
        }
      }

      for (const candidate of slice) {
        if (activeCandidates.length >= targetCount) break
        if (candidate.tenantId == null) {
          if (await resolveNullTenantActive()) activeCandidates.push(candidate)
          else inactiveCandidates.push(candidate)
          continue
        }
        const key = String(candidate.tenantId).trim()
        if (key.length === 0 || failedTenantIds.has(key)) {
          inactiveCandidates.push(candidate)
          continue
        }
        if (tenantActiveCache.get(key) === true) {
          activeCandidates.push(candidate)
        } else {
          inactiveCandidates.push(candidate)
        }
      }
    }

    return { activeCandidates, inactiveCandidates }
  }

  const maxSerialLookups = normalizePositiveCap(
    params.maxDistinctTenantLookups,
    MAX_UNHINTED_STAFF_SERIAL_TENANT_LOOKUPS,
  )
  for (const candidate of params.candidates) {
    if (activeCandidates.length >= targetCount) break
    if (candidate.tenantId == null) {
      if (await resolveNullTenantActive()) activeCandidates.push(candidate)
      else inactiveCandidates.push(candidate)
      continue
    }
    const key = String(candidate.tenantId).trim()
    if (key.length === 0 || failedTenantIds.has(key)) {
      inactiveCandidates.push(candidate)
      continue
    }
    let active = tenantActiveCache.get(key)
    if (active === undefined) {
      if (lookupsUsed >= maxSerialLookups) break
      lookupsUsed += 1
      try {
        active = await params.isTenantActive(key)
        tenantActiveCache.set(key, active)
      } catch (error) {
        if (params.onLookupError) {
          failedTenantIds.add(key)
          params.onLookupError(error)
          inactiveCandidates.push(candidate)
          continue
        }
        throw error
      }
    }
    if (active) activeCandidates.push(candidate)
    else inactiveCandidates.push(candidate)
  }

  return { activeCandidates, inactiveCandidates }
}

/**
 * Resolves an unhinted staff password sign-in across potentially multiple
 * tenants while keeping password verification work constant (when
 * `padToMaxChecks` is true, the default).
 *
 * When more than `maxChecks` active password accounts share an email, active
 * tenants are prioritized ahead of inactive tenants (oldest-first within each
 * group) so deactivated/soft-deleted tenants cannot evict an active account
 * from the bounded verification window. Note: if > `maxChecks` active-tenant
 * accounts share an email and both an in-window oldest account and a truncated
 * later account share the exact same password, the oldest in-window account
 * still resolves rather than letting an attacker who creates `maxChecks` rows
 * re-open the cross-tenant sign-in DoS (#14643).
 */
export async function resolveUnhintedStaffLoginCandidate<TUser extends StaffLoginCandidateUser>(params: {
  users: readonly TUser[]
  password: string
  verifyPassword: (user: TUser | null, password: string) => Promise<boolean>
  isTenantActive: (tenantId: string | null | undefined) => Promise<boolean>
  resolveActiveTenantIds?: (tenantIds: readonly string[]) => Promise<ReadonlySet<string>>
  equalizeTenantLookupId?: string
  maxChecks?: number
  maxTenantLookups?: number
  padToMaxChecks?: boolean
}): Promise<StaffLoginResolution<TUser>> {
  const maxChecks = normalizePositiveCap(params.maxChecks, MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
  const padToMaxChecks = params.padToMaxChecks !== false
  const ordered = deduplicateUsersById(sortStaffUsersOldestFirst(params.users))
  const eligible = ordered.filter(isEligibleStaffPasswordLoginCandidate)

  const tenantActiveCache = new Map<string, boolean>()
  let tenantLookupExecuted = false
  const trackedIsTenantActive = async (tenantId: string | null | undefined): Promise<boolean> => {
    if (tenantId != null && String(tenantId).trim().length > 0) {
      tenantLookupExecuted = true
    }
    return params.isTenantActive(tenantId)
  }
  const trackedResolveActiveTenantIds = params.resolveActiveTenantIds
    ? async (tenantIds: readonly string[]): Promise<ReadonlySet<string>> => {
      if (tenantIds.some((id) => String(id).trim().length > 0)) {
        tenantLookupExecuted = true
      }
      return params.resolveActiveTenantIds!(tenantIds)
    }
    : undefined
  const checkTenantActive = async (tenantId: string | null | undefined): Promise<boolean> => {
    if (tenantId == null) return params.isTenantActive(tenantId)
    const key = String(tenantId).trim()
    if (key.length === 0) return false
    const cached = tenantActiveCache.get(key)
    if (cached !== undefined) return cached
    const active = await trackedIsTenantActive(key)
    tenantActiveCache.set(key, active)
    return active
  }

  let prioritizedEligible = eligible
  if (eligible.length > maxChecks) {
    const { activeCandidates, inactiveCandidates } = await classifyStaffCandidatesByTenantActivity({
      candidates: eligible,
      targetActiveCount: maxChecks,
      isTenantActive: trackedIsTenantActive,
      resolveActiveTenantIds: trackedResolveActiveTenantIds,
      tenantActiveCache,
      maxDistinctTenantLookups: params.maxTenantLookups,
    })
    prioritizedEligible = activeCandidates.length >= maxChecks
      ? activeCandidates
      : [...activeCandidates, ...inactiveCandidates.slice(0, Math.max(0, maxChecks - activeCandidates.length))]
  }

  const candidatesToCheck = prioritizedEligible.slice(0, maxChecks)
  const totalChecks = padToMaxChecks ? maxChecks : candidatesToCheck.length

  const passwordMatches: Array<{ user: TUser; proof: PasswordSessionProof }> = []
  for (let i = 0; i < totalChecks; i += 1) {
    const candidate = candidatesToCheck[i] ?? null
    if (candidate) {
      const proof = capturePasswordSessionProof(candidate)
      const matched = await params.verifyPassword(candidate, params.password)
      if (matched) {
        passwordMatches.push({ user: candidate, proof })
      }
    } else {
      await params.verifyPassword(null, params.password)
    }
  }

  const activeMatches: Array<{ user: TUser; proof: PasswordSessionProof }> = []
  if (passwordMatches.length > 0) {
    if (trackedResolveActiveTenantIds) {
      const uncachedMatchTenantIds = Array.from(
        new Set(
          passwordMatches
            .map((match) => match.user.tenantId)
            .filter((tenantId): tenantId is string => tenantId != null && String(tenantId).trim().length > 0)
            .map((tenantId) => String(tenantId).trim())
            .filter((tenantId) => !tenantActiveCache.has(tenantId)),
        ),
      )
      if (uncachedMatchTenantIds.length > 1) {
        const activeSet = await trackedResolveActiveTenantIds(uncachedMatchTenantIds)
        for (const tenantId of uncachedMatchTenantIds) {
          tenantActiveCache.set(tenantId, activeSet.has(tenantId))
        }
      }
    }
    for (const match of passwordMatches) {
      if (await checkTenantActive(match.user.tenantId)) {
        activeMatches.push(match)
      }
    }
  }

  if (!tenantLookupExecuted && params.equalizeTenantLookupId) {
    await params.isTenantActive(params.equalizeTenantLookupId)
  }

  if (activeMatches.length === 1) {
    return {
      ok: true,
      user: activeMatches[0].user,
      proof: activeMatches[0].proof,
    }
  }

  // Only attribute a failure to a specific account/tenant when unambiguous so
  // cross-tenant failures never leak into another tenant's audit stream.
  if (
    eligible.length === 0
    && ordered.length === 1
    && isInteractiveStaffUser(ordered[0])
    && ordered[0].isConfirmed === false
  ) {
    return { ok: false, auditUser: ordered[0], reason: 'account_deactivated' }
  }
  if (passwordMatches.length === 1 && activeMatches.length === 0) {
    return { ok: false, auditUser: passwordMatches[0].user, reason: 'tenant_unavailable' }
  }
  if (ordered.length === 1 && eligible.length === 1 && passwordMatches.length === 0) {
    return { ok: false, auditUser: eligible[0], reason: 'invalid_password' }
  }
  return { ok: false, auditUser: null, reason: 'invalid_credentials' }
}

/**
 * Returns all eligible active interactive staff accounts for password reset,
 * deduplicated and ordered oldest-first (before tenant-active filtering and capping).
 */
export function filterAndSortStaffResetCandidates<
  TUser extends Pick<User, 'id' | 'isConfirmed' | 'kind' | 'createdAt'>,
>(users: readonly TUser[]): TUser[] {
  return deduplicateUsersById(sortStaffUsersOldestFirst(users)).filter(isEligibleStaffResetTarget)
}

/**
 * Selects eligible active staff accounts for an unhinted password reset,
 * ordered oldest-first and bounded to `maxTargets`.
 */
export function selectUnhintedStaffResetTargets<
  TUser extends Pick<User, 'id' | 'isConfirmed' | 'kind' | 'createdAt'>,
>(
  users: readonly TUser[],
  maxTargets: number = MAX_UNHINTED_STAFF_RESET_TARGETS,
): TUser[] {
  const limit = normalizePositiveCap(maxTargets, MAX_UNHINTED_STAFF_RESET_TARGETS)
  return filterAndSortStaffResetCandidates(users).slice(0, limit)
}
