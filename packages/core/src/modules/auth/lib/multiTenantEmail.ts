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
        const idCmp = String(a.user.id).localeCompare(String(b.user.id))
        if (idCmp !== 0) return idCmp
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
 * Resolves an unhinted staff password sign-in across potentially multiple
 * tenants while keeping the password verification work constant.
 */
export async function resolveUnhintedStaffLoginCandidate<TUser extends StaffLoginCandidateUser>(params: {
  users: readonly TUser[]
  password: string
  verifyPassword: (user: TUser | null, password: string) => Promise<boolean>
  isTenantActive: (tenantId: string | null | undefined) => Promise<boolean>
  maxChecks?: number
}): Promise<StaffLoginResolution<TUser>> {
  const maxChecks = Math.max(1, params.maxChecks ?? MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
  const ordered = deduplicateUsersById(sortStaffUsersOldestFirst(params.users))
  const eligible = ordered.filter(isEligibleStaffPasswordLoginCandidate)
  const candidatesToCheck = eligible.slice(0, maxChecks)

  const passwordMatches: Array<{ user: TUser; proof: PasswordSessionProof }> = []
  for (let i = 0; i < maxChecks; i += 1) {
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
  for (const match of passwordMatches) {
    if (await params.isTenantActive(match.user.tenantId)) {
      activeMatches.push(match)
    }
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
  if (eligible.length === 0 && ordered.length === 1 && ordered[0].isConfirmed === false) {
    return { ok: false, auditUser: ordered[0], reason: 'account_deactivated' }
  }
  if (passwordMatches.length === 1 && activeMatches.length === 0) {
    return { ok: false, auditUser: passwordMatches[0].user, reason: 'tenant_unavailable' }
  }
  if (eligible.length === 1 && passwordMatches.length === 0) {
    return { ok: false, auditUser: eligible[0], reason: 'invalid_password' }
  }
  return { ok: false, auditUser: null, reason: 'invalid_credentials' }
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
  const limit = Math.max(1, maxTargets)
  return deduplicateUsersById(sortStaffUsersOldestFirst(users))
    .filter(isEligibleStaffResetTarget)
    .slice(0, limit)
}
