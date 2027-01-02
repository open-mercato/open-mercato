import { invalidateStaffAuth } from '../lib/staffAuthCache'
import { EntityManager, type RequiredEntityData } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { User, Role, UserRole, Session, PasswordReset, LoginToken, type SessionSsoProvenance } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { generateAuthToken, hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { isUserEffectivelySuperAdmin } from '@open-mercato/core/modules/auth/lib/grantChecks'
import {
  AuthSessionRejectedError,
  matchesLoginTokenSessionProof,
  matchesPasswordSessionProof,
  type SessionEligibilityProof,
} from '../lib/sessionEligibility'
import { isWithinPasswordByteLimit } from '@open-mercato/shared/lib/auth/passwordPolicy'

const logger = createLogger('auth').child({ component: 'auth-service' })

export class AuthService {
  constructor(private em: EntityManager) {}

  async findUserByEmail(email: string) {
    const emailHashes = emailHashLookupValues(email)
    return runWithSealedReadsKept(() => findOneWithDecryption(this.em, User, {
      deletedAt: null,
      $or: [
        { email },
        { emailHash: { $in: emailHashes } },
      ],
    } as any))
  }

  async findUsersByEmail(email: string) {
    const emailHashes = emailHashLookupValues(email)
    return runWithSealedReadsKept(() => findWithDecryption(
      this.em,
      User,
      {
        deletedAt: null,
        $or: [
          { email },
          { emailHash: { $in: emailHashes } },
        ],
      } as any,
      { orderBy: { createdAt: 'asc', id: 'asc' } },
    ))
  }

  async findUserByEmailAndTenant(email: string, tenantId: string) {
    const emailHashes = emailHashLookupValues(email)
    return runWithSealedReadsKept(() => findOneWithDecryption(
      this.em,
      User,
      {
        tenantId,
        deletedAt: null,
        $or: [
          { email },
          { emailHash: { $in: emailHashes } },
        ],
      } as any,
      undefined,
      { tenantId },
    ))
  }

  async verifyPassword(user: User | null, password: string) {
    const storedHash = user?.passwordHash ?? null
    const hasher = getPasswordHasher()
    // Always run a password verification — a dummy one when the user is absent
    // or has no password — so login latency does not reveal whether the account
    // exists (timing-based enumeration, issue #2242).
    if (storedHash === null) {
      await hasher.equalizeTiming(password)
      return false
    }
    return hasher.verify(password, storedHash)
  }

  /**
   * After a successful login, replace a hash made with an outdated algorithm or
   * parameters (`OM_PASSWORD_HASH`) with a fresh one. Best effort: a failure is
   * logged and reported, never thrown, so it can not fail the login. The update
   * is a compare-and-swap on the old hash, so a concurrent password change wins,
   * and it leaves `updated_at` alone so it never causes an optimistic-lock 409.
   */
  async rehashPasswordIfNeeded(user: User, password: string): Promise<boolean> {
    const storedHash = user.passwordHash ?? null
    if (!storedHash) return false
    const hasher = getPasswordHasher()
    try {
      if (!hasher.needsRehash(storedHash)) return false
      const nextHash = await hasher.hash(password)
      const affected = await this.em.nativeUpdate(
        User,
        {
          id: user.id,
          tenantId: user.tenantId ?? null,
          organizationId: user.organizationId ?? null,
          passwordHash: storedHash,
        },
        { passwordHash: nextHash },
      )
      if (affected === 0) return false
      return true
    } catch (error) {
      logger.warn('Password rehash after login failed', { userId: String(user.id), err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'auth',
        code: 'auth.password_rehash_failed',
        attributes: { userId: String(user.id) },
      })
      return false
    }
  }

  async updateLastLoginAt(user: User) {
    const now = new Date()
    // Use native update to avoid flushing unrelated entities that might be pending in this EM
    await this.em.nativeUpdate(User, { id: user.id }, { lastLoginAt: now })
    user.lastLoginAt = now
  }

  async getUserRoles(user: User, tenantId?: string | null): Promise<string[]> {
    const resolvedTenantId = tenantId ?? user.tenantId ?? null
    if (!resolvedTenantId) return []
    const links = await runWithSealedReadsKept(() => findWithDecryption(
      this.em,
      UserRole,
      { user, deletedAt: null, role: { tenantId: resolvedTenantId, deletedAt: null } as any },
      { populate: ['role'] },
      { tenantId: resolvedTenantId, organizationId: user.organizationId ?? null },
    ))
    // A populated `role` can still be null when the link points at a soft-deleted
    // role (the Role soft-delete filter suppresses hydration), e.g. an admin link
    // orphaned by a re-seed during interrupted-provisioning recovery. Dropping such
    // links keeps role resolution from throwing on the login / session-refresh hot
    // path, mirroring resolveCanonicalStaffAuthContext in lib/sessionIntegrity.ts.
    return links
      .map((l) => l.role)
      .filter((role): role is Role => !!role)
      .map((role) => role.name)
      .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
  }


  async createSession(user: User, expiresAt: Date, proof?: SessionEligibilityProof): Promise<{ session: Session; token: string }> {
    if (!proof) return this.createSessionWithEntityManager(this.em, user, expiresAt)
    return this.em.transactional(async (txEm) => {
      const currentUser = await this.findLockedSessionUser(txEm, user)
      if (!currentUser) throw new AuthSessionRejectedError()
      if (proof.kind === 'password') {
        if (!matchesPasswordSessionProof(currentUser, proof)) throw new AuthSessionRejectedError()
      } else {
        if (!matchesLoginTokenSessionProof(currentUser)) throw new AuthSessionRejectedError()
        if (proof.disallowSuperAdmin !== false && await isUserEffectivelySuperAdmin(txEm, String(currentUser.id))) {
          throw new AuthSessionRejectedError()
        }
      }
      return this.createSessionWithEntityManager(txEm, currentUser, expiresAt)
    })
  }

  private async findLockedSessionUser(em: EntityManager, user: User): Promise<User | null> {
    const tenantId = user.tenantId ?? null
    const organizationId = user.organizationId ?? null
    return runWithSealedReadsKept(() => findOneWithDecryption(
      em, User,
      { id: user.id, tenantId, organizationId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId },
    ))
  }

  protected async createSessionWithEntityManager(
    em: EntityManager,
    user: User,
    expiresAt: Date,
    ssoProvenance?: SessionSsoProvenance,
  ): Promise<{ session: Session; token: string }> {
    if (!(await isStaffTenantActive(em, user.tenantId))) {
      throw new Error('[internal] Tenant is not available for authentication')
    }
    const rawToken = generateAuthToken()
    const tokenHash = hashAuthToken(rawToken)
    const session = em.create(Session, { user, token: tokenHash, expiresAt, createdAt: new Date(), ...(ssoProvenance ? { ssoProvenance } : {}) } as RequiredEntityData<Session>)
    await em.persist(session).flush()
    return { session, token: rawToken }
  }

  async deleteSessionByToken(token: string) {
    await this.deleteSessionByTokenWithResult(token)
  }

  async deleteSessionByTokenWithResult(token: string): Promise<boolean> {
    const hashedToken = hashAuthToken(token)
    const deleted = await this.em.nativeDelete(Session, { token: hashedToken })
    return deleted > 0
  }

  async deleteSessionById(sessionId: string) {
    await this.em.nativeDelete(Session, { id: sessionId })
  }

  async findActiveSessionById(sessionId: string): Promise<Session | null> {
    const session = await this.em.findOne(Session, { id: sessionId, deletedAt: null })
    if (!session) return null
    if (session.expiresAt.getTime() < Date.now()) return null
    return session
  }

  async deleteAllUserSessions(userId: string) {
    await this.em.nativeDelete(Session, { user: userId })
    invalidateStaffAuth(userId)
  }

  /** @internal Operator maintenance command. The caller owns the transaction. */
  async deleteSessionsInScope(tenantId: string | null, em: EntityManager): Promise<number> {
    return em.nativeDelete(Session, tenantId === null ? {} : { user: { tenantId } })
  }

  async isSessionEligible(session: Session, _user: User): Promise<boolean> {
    return session.ssoProvenance == null
  }

  async refreshFromSessionToken(token: string) {
    return runWithSealedReadsKept(() => this.refreshFromSessionTokenWithSealedReads(token), { driverOutage: true })
  }

  private async refreshFromSessionTokenWithSealedReads(token: string) {
    const now = new Date()
    const hashedToken = hashAuthToken(token)
    const sess = await this.em.findOne(Session, { token: hashedToken })
    if (!sess || sess.deletedAt || sess.expiresAt <= now) return null
    const user = await findOneWithDecryption(this.em, User, { id: sess.user.id, deletedAt: null })
    if (!user) return null
    if (!(await isStaffTenantActive(this.em, user.tenantId))) return null
    if (!(await this.isSessionEligible(sess, user))) return null
    const roles = await this.getUserRoles(user, user.tenantId ?? null)
    return { user, roles, session: sess }
  }

  async requestPasswordReset(email: string, tenantId?: string) {
    let user: User | null
    if (tenantId) {
      user = await this.findUserByEmailAndTenant(email, tenantId)
    } else {
      const users = await this.findUsersByEmail(email)
      user = users.length === 1 ? users[0] : null
    }
    if (!user) return null
    return this.issuePasswordResetForUser(user)
  }

  async requestPasswordResetForUser(user: User) {
    return this.issuePasswordResetForUser(user)
  }

  private async issuePasswordResetForUser(user: User) {
    if (user.isConfirmed === false || user.kind === 'agent' || user.kind === 'service') return null
    const requestedEmail = user.email
    return this.em.transactional(async (txEm) => {
      const currentUser = await this.findLockedSessionUser(txEm, user)
      if (
        !currentUser
        || currentUser.email !== requestedEmail
        || currentUser.isConfirmed === false
        || currentUser.kind === 'agent'
        || currentUser.kind === 'service'
        || !(await isStaffTenantActive(txEm, currentUser.tenantId))
      ) return null
      const rawToken = generateAuthToken()
      const tokenHash = hashAuthToken(rawToken)
      const now = new Date()
      const expiresAt = new Date(now.getTime() + 60 * 60 * 1000)
      await txEm.nativeUpdate(PasswordReset, { user: currentUser.id, usedAt: null }, { usedAt: now })
      const row = txEm.create(PasswordReset, { user: currentUser, token: tokenHash, expiresAt, createdAt: now })
      await txEm.persist(row).flush()
      return { user: currentUser, token: rawToken }
    })
  }

  private async findUnconsumedPasswordReset(token: string): Promise<PasswordReset | null> {
    const now = new Date()
    const hashedToken = hashAuthToken(token)
    const row = await this.em.findOne(PasswordReset, { token: hashedToken })
    if (!row) return null
    if (row.usedAt && row.usedAt <= now) return null
    if (row.expiresAt <= now) return null
    return row
  }

  async isPasswordResetTokenValid(token: string): Promise<boolean> {
    const row = await this.findUnconsumedPasswordReset(token)
    if (!row) return false
    const user = await findOneWithDecryption(this.em, User, { id: row.user.id, deletedAt: null })
    return user != null
  }

  async confirmPasswordReset(token: string, newPassword: string): Promise<User | null> {
    if (!isWithinPasswordByteLimit(newPassword)) return null
    const row = await this.findUnconsumedPasswordReset(token)
    if (!row) return null
    const passwordHash = await getPasswordHasher().hash(newPassword)
    const userId = String(row.user.id)
    return this.em.transactional(async (txEm) => {
      const user = await findOneWithDecryption(
        txEm, User, { id: userId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!user) return null
      const now = new Date()
      const affected = await txEm.nativeUpdate(
        PasswordReset,
        { id: row.id, user: userId, token: hashAuthToken(token), usedAt: null, expiresAt: { $gt: now } },
        { usedAt: now },
      )
      if (affected === 0) return null
      await txEm.nativeUpdate(PasswordReset, { user: userId, usedAt: null }, { usedAt: now })
      user.passwordHash = passwordHash
      await txEm.flush()
      await txEm.nativeDelete(Session, { user: userId })
      await txEm.nativeDelete(LoginToken, { user: userId, usedAt: null })
      return user
    })
  }
}
