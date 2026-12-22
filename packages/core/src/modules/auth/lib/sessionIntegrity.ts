import { resolveStaffGrants } from './staffAuthCache'
import type { AuthService } from '../services/authService'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { Role, RoleAcl, Session, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { roleAclHasGlobalOrganizationScope, userAclHasGlobalOrganizationScope } from '../services/roleOrganizationScope'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const INVALID_SCOPE = Symbol('invalid-scope')

type NormalizedScopeId = string | null | typeof INVALID_SCOPE

function normalizeScopeId(value: unknown): NormalizedScopeId {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return INVALID_SCOPE
  const trimmed = value.trim()
  if (!trimmed) return null
  return UUID_RE.test(trimmed) ? trimmed : INVALID_SCOPE
}

function resolveActorTenantId(auth: NonNullable<AuthContext>): NormalizedScopeId {
  const actorTenantId = (auth as { actorTenantId?: unknown }).actorTenantId
  return normalizeScopeId(actorTenantId ?? auth.tenantId ?? null)
}

function resolveActorOrganizationId(auth: NonNullable<AuthContext>): NormalizedScopeId {
  const actorOrgId = (auth as { actorOrgId?: unknown }).actorOrgId
  return normalizeScopeId(actorOrgId ?? auth.orgId ?? null)
}

/**
 * The session check never shows the user's encrypted fields (it matches the e-mail by its hash), so
 * it keeps the stored values when the tenant key is unavailable, also during a selected-driver
 * outage: a signed-in user keeps a working session and each page shows its own 503.
 */
export function resolveCanonicalStaffAuthContext(
  em: EntityManager,
  auth: AuthContext,
  resolveAuthService?: () => Pick<AuthService, 'isSessionEligible'>,
  verifiedToken?: string,
): Promise<AuthContext> {
  return runWithSealedReadsKept(
    () => resolveCanonicalStaffAuthContextWithSealedReads(em, auth, resolveAuthService, verifiedToken),
    { driverOutage: true },
  )
}

async function resolveCanonicalStaffAuthContextWithSealedReads(
  em: EntityManager,
  auth: AuthContext,
  resolveAuthService?: () => Pick<AuthService, 'isSessionEligible'>,
  verifiedToken?: string,
): Promise<AuthContext> {
  if (!auth) return null
  if (auth.isApiKey) return auth

  const subjectId = normalizeScopeId(auth.sub)
  const actorTenantId = resolveActorTenantId(auth)
  const actorOrganizationId = resolveActorOrganizationId(auth)
  if (
    subjectId === INVALID_SCOPE ||
    actorTenantId === INVALID_SCOPE ||
    actorOrganizationId === INVALID_SCOPE
  ) {
    return null
  }

  // Session binding: when the JWT carries an `sid` claim, require the referenced session to
  // still exist (not soft-deleted, not expired). This is what makes logout / password-reset
  // actually invalidate an already-issued JWT.
  //
  // Legacy tokens (pre-migration, without `sid`) are allowed through during the grace period so
  // that rolling deployments don't force-logout every user. `verifyJwt` owns that window: it only
  // marks a payload `_legacyToken` while the token's own `iat` is within JWT_LEGACY_GRACE_MINUTES
  // and before JWT_LEGACY_CUTOVER_AT, so an aged or post-cutover raw-secret token fails
  // verification before reaching this point and every remaining token must carry a live `sid`.
  const sessionId = normalizeScopeId(typeof auth.sid === 'string' ? auth.sid : null)
  if (sessionId === INVALID_SCOPE) return null
  if (sessionId === null) {
    // Legacy token without sid — allow only if it was verified via the legacy fallback path.
    // The `_legacyToken` flag is set by `verifyJwt` when a token passes raw-secret verification
    // but fails audience-derived verification. Without this flag, reject.
    if ((auth as Record<string, unknown>)._legacyToken === true) {
      // Allow through without session validation — the token will expire naturally
    } else {
      return null
    }
  }
  // The session-revocation check and the user load are independent (neither reads
  // the other's result), so they run concurrently to collapse two sequential DB
  // round-trips into one. The `em` here is a fresh request-scoped EntityManager
  // (resolved per request, never inside an explicit transaction), so concurrent
  // reads on it are safe.
  //
  // The session lookup is bound to the token subject (`user: subjectId`) so the
  // referenced session must actually belong to the JWT's subject. Without this
  // binding, a forged-but-otherwise-valid token could pair `sub` for one user with
  // a still-live `sid` belonging to another, evading per-user session revocation
  // (logout / deleteAllUserSessions / password reset).
  const sessionPromise = sessionId !== null
    ? findOneWithDecryption(em, Session, { id: sessionId, user: subjectId, deletedAt: null })
    : Promise.resolve(null)
  const userPromise = findOneWithDecryption(
    em,
    User,
    { id: subjectId, deletedAt: null },
    undefined,
    { tenantId: actorTenantId, organizationId: actorOrganizationId },
  )
  const [session, user] = await Promise.all([sessionPromise, userPromise])

  if (sessionId !== null) {
    if (!session) return null
    if (resolveSessionUserId(session) !== subjectId) return null
    if (session.expiresAt.getTime() < Date.now()) return null
  }

  if (!user || user.isConfirmed === false) return null
  const sealedEmail = looksLikeEncryptedPayload(user.email)
  const sealedClaim = looksLikeEncryptedPayload(auth.email)
  let canonicalEmail = sealedClaim ? undefined : auth.email
  if (typeof auth.email === 'string' && auth.email !== user.email) {
    if (sealedClaim) {
      if (!(await storedEmailMatches(em, user.id, auth.email))) return null
      if (!sealedEmail) canonicalEmail = user.email
    } else if (sealedEmail) {
      const emailHash = user.emailHash
      if (!emailHash || !emailHashLookupValues(auth.email).includes(emailHash)) return null
    } else {
      if (typeof user.email !== 'string' || auth.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) return null
      canonicalEmail = user.email
    }
  }

  const currentTenantId = normalizeScopeId(user.tenantId ?? null)
  const currentOrganizationId = normalizeScopeId(user.organizationId ?? null)
  if (
    currentTenantId === INVALID_SCOPE ||
    currentOrganizationId === INVALID_SCOPE ||
    currentTenantId !== actorTenantId ||
    currentOrganizationId !== actorOrganizationId
  ) {
    return null
  }
  if (!(await isStaffTenantActive(em, currentTenantId))) return null

  if (session?.ssoProvenance != null) {
    const authService = resolveAuthService?.()
    if (!(await authService?.isSessionEligible(session, user))) return null
  }

  const { roles, isSuperAdmin } = await resolveStaffGrants(
    sessionId && currentTenantId ? verifiedToken : undefined,
    user.id,
    () => loadStaffGrants(em, user.id, currentTenantId, currentOrganizationId),
  )

  return {
    ...auth,
    ...(canonicalEmail !== auth.email ? { email: canonicalEmail } : {}),
    sub: user.id,
    tenantId: currentTenantId,
    orgId: currentOrganizationId,
    roles,
    isSuperAdmin,
  }
}

async function loadStaffGrants(
  em: EntityManager,
  userId: string,
  currentTenantId: string | null,
  currentOrganizationId: string | null,
) {
  // Role links and the per-user super-admin flag are likewise independent, so they
  // run concurrently. The role-level super-admin lookup depends on the resolved
  // role ids, so it stays sequential after the links resolve (and is skipped
  // entirely when the per-user flag already grants super-admin).
  const linksPromise = currentTenantId
    ? findWithDecryption(
        em,
        UserRole,
        {
          user: userId,
          deletedAt: null,
          role: { tenantId: currentTenantId, deletedAt: null } as unknown as Role,
        } as never,
        { populate: ['role'] },
        { tenantId: currentTenantId, organizationId: currentOrganizationId },
      )
    : Promise.resolve([] as UserRole[])
  const userAclSuperAdminPromise = currentTenantId
    ? userAclGrantsSuperAdmin(em, userId, currentTenantId, currentOrganizationId)
    : Promise.resolve(false)
  const [links, userAclSuperAdmin] = await Promise.all([linksPromise, userAclSuperAdminPromise])

  const linkedRoles = links
    .map((link) => link.role)
    .filter((role): role is Role => !!role)

  const roles = linkedRoles
    .map((role) => role.name)
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)

  const isSuperAdmin = currentTenantId
    ? userAclSuperAdmin || (await roleAclGrantsSuperAdmin(em, linkedRoles, currentTenantId, currentOrganizationId))
    : false

  return { roles, isSuperAdmin }
}

type StoredUserEmailDatabase = {
  users: { id: string; email: string | null; deleted_at: Date | null }
}

/**
 * A credential minted while the tenant key was unavailable carries the stored ciphertext as its
 * e-mail claim. Once the key is back the decrypted e-mail no longer equals it, so the claim is
 * checked against the stored column instead: the ciphertext has a random IV, so only a credential
 * minted for the current stored value matches.
 */
async function storedEmailMatches(em: EntityManager, userId: string, claim: string): Promise<boolean> {
  const row = await em
    .getKysely<StoredUserEmailDatabase>()
    .selectFrom('users')
    .select('email')
    .where('id', '=', userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return typeof row?.email === 'string' && row.email === claim
}

function resolveSessionUserId(session: Session): string | null {
  const owner = (session as { user?: unknown }).user
  if (typeof owner === 'string') return owner
  if (owner && typeof owner === 'object') {
    const ownerId = (owner as { id?: unknown }).id
    if (typeof ownerId === 'string') return ownerId
  }
  return null
}

async function userAclGrantsSuperAdmin(
  em: EntityManager,
  userId: string,
  tenantId: string,
  organizationId: string | null,
): Promise<boolean> {
  const userAcl = await findOneWithDecryption(
    em,
    UserAcl,
    {
      user: userId,
      tenantId,
      isSuperAdmin: true,
      deletedAt: null,
    } as never,
    undefined,
    { tenantId, organizationId },
  )
  return userAcl?.isSuperAdmin === true && userAclHasGlobalOrganizationScope(userAcl)
}

async function roleAclGrantsSuperAdmin(
  em: EntityManager,
  linkedRoles: Role[],
  tenantId: string,
  organizationId: string | null,
): Promise<boolean> {
  const roleIds = Array.from(
    new Set(
      linkedRoles
        .map((role) => (role?.id ? String(role.id) : null))
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  )
  if (!roleIds.length) return false

  const roleAcls = await findWithDecryption(
    em,
    RoleAcl,
    {
      tenantId,
      isSuperAdmin: true,
      deletedAt: null,
      role: { $in: roleIds },
    } as never,
    undefined,
    { tenantId, organizationId },
  )
  return roleAcls.some((acl) => acl.isSuperAdmin === true && roleAclHasGlobalOrganizationScope(acl))
}

export async function isAuthContextValid(
  em: EntityManager,
  auth: AuthContext,
  resolveAuthService?: () => Pick<AuthService, 'isSessionEligible'>,
): Promise<boolean> {
  return (await resolveCanonicalStaffAuthContext(em, auth, resolveAuthService)) !== null
}
