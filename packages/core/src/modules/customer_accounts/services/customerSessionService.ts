import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { EntityManager } from '@mikro-orm/postgresql'
import { CustomerUser, CustomerUserSession } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { signAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import {
  CustomerSessionRejectedError,
  matchesCustomerPasswordSessionProof,
  type CustomerPasswordSessionProof,
  type CustomerSessionEligibilityRow,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'

export const CUSTOMER_JWT_AUDIENCE = 'customer'
const CUSTOMER_JWT_TTL_SECONDS = 60 * 60 * 8

const DEFAULT_SESSION_TTL_DAYS = 30
const DEFAULT_MAX_SESSIONS_PER_USER = 5

function resolveMaxSessionsPerUser(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.MAX_CUSTOMER_SESSIONS_PER_USER
  if (!raw) return DEFAULT_MAX_SESSIONS_PER_USER
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_SESSIONS_PER_USER
  return Math.floor(parsed)
}

export interface CustomerSessionRetentionConfig {
  sessionTtlDays: number
  maxSessionsPerUser: number
}

export function resolveCustomerSessionRetentionConfig(
  env: Record<string, string | undefined> = process.env,
): CustomerSessionRetentionConfig {
  const rawDays = env.CUSTOMER_SESSION_TTL_DAYS
  const parsedDays = rawDays ? Number(rawDays) : Number.NaN
  const sessionTtlDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : DEFAULT_SESSION_TTL_DAYS
  return {
    sessionTtlDays,
    maxSessionsPerUser: resolveMaxSessionsPerUser(env),
  }
}

function readableIdentityValue(value: string | null | undefined): string {
  return value && !isEncryptedPayloadShape(value) ? value : ''
}

type CustomerSessionEligibilityDatabase = {
  customer_users: {
    id: string
    tenant_id: string
    organization_id: string
    email_hash: string
    is_active: boolean
    deleted_at: Date | string | null
    email_verified_at: Date | string | null
    locked_until: Date | string | null
    password_hash: string | null
    sessions_revoked_at: Date | string | null
  }
}

export class CustomerSessionService {
  constructor(private em: EntityManager) {}

  /**
   * @internal — use issueCustomerSessionResponse
   */
  async createSession(
    user: CustomerUser,
    resolvedFeatures: string[],
    ip?: string | null,
    userAgent?: string | null,
    proof?: CustomerPasswordSessionProof,
  ): Promise<{ rawToken: string; jwt: string; session: CustomerUserSession }> {
    const rawToken = generateSecureToken()
    const tokenHash = hashToken(rawToken)
    const { sessionTtlDays: days } = resolveCustomerSessionRetentionConfig()
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000)

    const session = await withAdvisoryXactLock(this.em, `customer_accounts:session_cap:${user.id}`, async (tx) => {
      if (proof) {
        const currentUser = await this.findLockedSessionUser(tx, user)
        if (
          !currentUser
          || !matchesCustomerPasswordSessionProof(currentUser, proof)
          || !(await isCustomerTenantActive(tx, user.tenantId))
        ) {
          throw new CustomerSessionRejectedError()
        }
      }
      await this.enforceSessionCap(tx, user.id, user.tenantId, user.organizationId)

      const created = tx.create(CustomerUserSession, {
        user: tx.getReference(CustomerUser, user.id),
        tenantId: user.tenantId,
        organizationId: user.organizationId,
        tokenHash,
        ipAddress: ip || null,
        userAgent: userAgent || null,
        expiresAt,
        lastUsedAt: new Date(),
        createdAt: new Date(),
      })
      await tx.persist(created).flush()
      return created
    })

    const jwt = this.signCustomerJwt(user, resolvedFeatures, session.id)

    return { rawToken, jwt, session }
  }

  private async findLockedSessionUser(
    tx: EntityManager,
    user: CustomerUser,
  ): Promise<CustomerSessionEligibilityRow | null> {
    const row = await tx.getKysely<CustomerSessionEligibilityDatabase>()
      .selectFrom('customer_users')
      .select([
        'email_hash',
        'is_active',
        'deleted_at',
        'email_verified_at',
        'locked_until',
        'password_hash',
        'sessions_revoked_at',
      ])
      .where('id', '=', user.id)
      .where('tenant_id', '=', user.tenantId)
      .where('organization_id', '=', user.organizationId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (!row) return null
    return {
      emailHash: row.email_hash,
      isActive: row.is_active,
      deletedAt: row.deleted_at,
      emailVerifiedAt: row.email_verified_at,
      lockedUntil: row.locked_until,
      passwordHash: row.password_hash,
      sessionsRevokedAt: row.sessions_revoked_at,
    }
  }

  signCustomerJwt(user: CustomerUser, resolvedFeatures: string[], sessionId: string): string {
    return signAudienceJwt(
      CUSTOMER_JWT_AUDIENCE,
      {
        sub: user.id,
        sid: sessionId,
        type: 'customer',
        tenantId: user.tenantId,
        orgId: user.organizationId,
        email: readableIdentityValue(user.email),
        displayName: readableIdentityValue(user.displayName),
        customerEntityId: user.customerEntityId || null,
        personEntityId: user.personEntityId || null,
        resolvedFeatures,
      },
      CUSTOMER_JWT_TTL_SECONDS,
    )
  }

  private isRevokedByUserCutoff(session: CustomerUserSession, user: CustomerUser | null | undefined): boolean {
    const revokedAt = user?.sessionsRevokedAt
    if (!revokedAt) return false
    const revokedAtMs = revokedAt instanceof Date ? revokedAt.getTime() : Date.parse(String(revokedAt))
    const createdAtMs = session.createdAt instanceof Date
      ? session.createdAt.getTime()
      : session.createdAt
        ? Date.parse(String(session.createdAt))
        : Number.NaN
    if (!Number.isFinite(revokedAtMs) || !Number.isFinite(createdAtMs)) return true
    return createdAtMs < revokedAtMs
  }

  async findByToken(rawToken: string, tenantId?: string): Promise<CustomerUserSession | null> {
    const tokenHash = hashToken(rawToken)
    const session = await runWithSealedReadsKept(
      () => this.em.findOne(CustomerUserSession, {
        tokenHash,
        deletedAt: null,
      }, { populate: ['user'], refresh: true }),
      { driverOutage: true },
    )
    if (!session) return null
    if (session.expiresAt.getTime() < Date.now()) return null
    const user = session.user as CustomerUser
    if (tenantId && user?.tenantId !== tenantId) return null
    if (this.isRevokedByUserCutoff(session, user)) return null
    return session
  }

  async refreshSession(
    rawToken: string,
    resolvedFeatures: string[],
  ): Promise<{ jwt: string; user: CustomerUser } | null> {
    const session = await this.findByToken(rawToken)
    if (!session) return null
    const user = session.user as CustomerUser
    if (!user || user.deletedAt || !user.isActive) return null
    if (this.isRevokedByUserCutoff(session, user)) return null
    if (!(await isCustomerTenantActive(this.em, user.tenantId))) return null

    const updated = await this.em.nativeUpdate(
      CustomerUserSession,
      { id: session.id, deletedAt: null },
      { lastUsedAt: new Date() },
    )
    if (updated === 0) return null
    const jwt = this.signCustomerJwt(user, resolvedFeatures, session.id)
    return { jwt, user }
  }

  async findActiveSessionById(sessionId: string): Promise<CustomerUserSession | null> {
    const session = await runWithSealedReadsKept(
      () => this.em.findOne(CustomerUserSession, {
        id: sessionId,
        deletedAt: null,
      }),
      { driverOutage: true },
    )
    if (!session) return null
    if (session.expiresAt.getTime() < Date.now()) return null
    return session
  }

  async findActiveSessionForClaims(input: {
    sessionId: string
    userId: string
    tenantId: string
    organizationId: string
  }): Promise<CustomerUserSession | null> {
    const session = await runWithSealedReadsKept(
      () => this.em.findOne(CustomerUserSession, {
        id: input.sessionId,
        user: {
          id: input.userId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        },
        deletedAt: null,
      }),
      { driverOutage: true },
    )
    if (!session) return null
    if (session.expiresAt.getTime() < Date.now()) return null
    return session
  }

  /**
   * Liveness probe for tokens that carry no `sid` claim — the pre-migration customer JWTs the
   * legacy raw-secret fallback still admits during a key rotation. Such a token cannot name the
   * session it was issued for, so the strongest statement we can make about it is whether the
   * customer is still signed in anywhere. A customer whose sessions have all been revoked
   * (logout, per-device revoke, admin action) has none, and the token must stop working.
   *
   * Existence is the whole answer, so this never presents encrypted columns and keeps sealed
   * values during a KMS outage — the same reason `findActiveSessionForClaims` next to it wraps
   * its lookup in `runWithSealedReadsKept`. Scope is still bound through the owning user so
   * pre-migration or legacy rows without `tenant_id` stay scoped cleanly.
   */
  async hasActiveSessionForUser(input: {
    userId: string
    tenantId: string
    organizationId: string
  }): Promise<boolean> {
    const session = await runWithSealedReadsKept(
      () => this.em.findOne(CustomerUserSession, {
        user: {
          id: input.userId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        },
        deletedAt: null,
        expiresAt: { $gt: new Date() },
      }),
      { driverOutage: true },
    )
    return session !== null
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.em.nativeUpdate(CustomerUserSession, { id: sessionId }, { deletedAt: new Date() })
  }

  private async enforceSessionCap(
    em: EntityManager,
    userId: string,
    tenantId: string,
    organizationId: string,
  ): Promise<void> {
    const cap = resolveMaxSessionsPerUser()
    const existing = await runWithSealedReadsKept(() => findWithDecryption(
      em,
      CustomerUserSession,
      {
        user: userId as any,
        deletedAt: null,
        expiresAt: { $gt: new Date() },
      },
      { orderBy: { createdAt: 'asc' } },
      { tenantId, organizationId },
    ))
    const toRevoke = existing.length - (cap - 1)
    if (toRevoke <= 0) return
    const oldestIds = existing.slice(0, toRevoke).map((s) => s.id)
    await em.nativeUpdate(
      CustomerUserSession,
      { id: { $in: oldestIds } },
      { deletedAt: new Date() },
    )
  }

  async revokeOtherUserSessions(userId: string, keepSessionId: string | null): Promise<void> {
    await this.em.nativeUpdate(
      CustomerUserSession,
      {
        user: { id: userId },
        deletedAt: null,
        ...(keepSessionId ? { id: { $ne: keepSessionId } } : {}),
      },
      { deletedAt: new Date() },
    )
  }

  async revokeAllUserSessions(userId: string, em?: EntityManager): Promise<void> {
    const now = new Date()
    const target = em ?? this.em
    await target.nativeUpdate(
      CustomerUser,
      { id: userId },
      { sessionsRevokedAt: now },
    )
    await target.nativeUpdate(
      CustomerUserSession,
      { user: userId, deletedAt: null },
      { deletedAt: now },
    )
  }

  /** @internal Operator maintenance command. The caller owns the transaction. */
  async revokeSessionsInScope(tenantId: string | null, em: EntityManager): Promise<number> {
    const now = new Date()
    const scope = tenantId === null ? {} : { tenantId }
    await em.nativeUpdate(
      CustomerUser,
      {
        ...scope,
        deletedAt: null,
        $or: [{ sessionsRevokedAt: null }, { sessionsRevokedAt: { $lt: now } }],
      },
      { sessionsRevokedAt: now },
    )
    return em.nativeUpdate(
      CustomerUserSession,
      { deletedAt: null, ...(tenantId === null ? {} : { user: scope }) },
      { deletedAt: now },
    )
  }
}
