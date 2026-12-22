import { lockPortalCustomerReferences } from '../lib/customer-reference-lock'
import { LockMode, UniqueConstraintViolationException, type RequiredEntityData } from '@mikro-orm/core'
import { EntityManager } from '@mikro-orm/postgresql'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import {
  CustomerUser,
  CustomerUserInvitation,
  CustomerUserRole,
  CustomerUserSession,
  CustomerRole,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { conflict, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import { isOwnedCompanyEntity } from '../lib/customerEntityOwnership'
import { pendingSignup } from '../lib/pendingSignup'

const INVITATION_TTL_MS = 72 * 60 * 60 * 1000 // 72 hours

const CUSTOMER_INVITATION_OWNERSHIP_CONFLICT_MARKER = Symbol.for('@open-mercato/CustomerInvitationOwnershipConflictError')

export class CustomerInvitationOwnershipConflictError extends Error {
  readonly [CUSTOMER_INVITATION_OWNERSHIP_CONFLICT_MARKER] = true

  constructor() {
    super('[internal] Pending invitation cannot be replaced by this portal inviter')
    this.name = 'CustomerInvitationOwnershipConflictError'
  }
}

export function isCustomerInvitationOwnershipConflictError(
  error: unknown,
): error is CustomerInvitationOwnershipConflictError {
  return !!error
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[CUSTOMER_INVITATION_OWNERSHIP_CONFLICT_MARKER] === true
}

// Use Symbol.for so the marker survives module duplication across bundle
// boundaries: the accept route and this service are bundled into separate
// chunks, so `instanceof` between them is false and the 409 mapping would
// silently degrade back into the raw 500 this error exists to prevent.
const CUSTOMER_INVITATION_EMAIL_CONFLICT_MARKER = Symbol.for('@open-mercato/CustomerInvitationEmailConflictError')

export class CustomerInvitationEmailConflictError extends Error {
  readonly [CUSTOMER_INVITATION_EMAIL_CONFLICT_MARKER] = true

  constructor(public readonly email: string) {
    super('[internal] An account with this email address already exists')
    this.name = 'CustomerInvitationEmailConflictError'
  }
}

/**
 * Bundle-safe check for {@link CustomerInvitationEmailConflictError}. Always prefer
 * this over `instanceof` — API routes reach this service through DI and resolve a
 * different copy of this module.
 */
export function isCustomerInvitationEmailConflictError(
  error: unknown,
): error is CustomerInvitationEmailConflictError {
  return !!error
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[CUSTOMER_INVITATION_EMAIL_CONFLICT_MARKER] === true
}

const POSTGRES_UNIQUE_VIOLATION = '23505'

/**
 * Unique-constraint detection that does not depend on `instanceof`: the MikroORM
 * copy this module is bundled with is not necessarily the one the driver throws
 * from, so fall back to the exception name and the Postgres SQLSTATE.
 */
function isUniqueConstraintViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown; cause?: unknown }
  if (candidate.name === 'UniqueConstraintViolationException') return true
  if (candidate.code === POSTGRES_UNIQUE_VIOLATION) return true
  const cause = candidate.cause as { code?: unknown } | undefined
  return !!cause && typeof cause === 'object' && cause.code === POSTGRES_UNIQUE_VIOLATION
}

export type CustomerInvitationRollbackState = {
  email: string
  token: string
  customerEntityId: string | null
  personEntityId: string | null
  roleIdsJson: string[]
  invitedByUserId: string | null
  invitedByCustomerUserId: string | null
  displayName: string | null
  expiresAt: Date
}

export class CustomerInvitationService {
  constructor(private em: EntityManager) {}

  async createInvitation(
    email: string,
    scope: { tenantId: string; organizationId: string },
    options: {
      customerEntityId?: string | null
      personEntityId?: string | null
      roleIds: string[]
      invitedByUserId?: string | null
      invitedByCustomerUserId?: string | null
      displayName?: string | null
    },
  ): Promise<{
    invitation: CustomerUserInvitation
    rawToken: string
    reused: boolean
    rollbackState: CustomerInvitationRollbackState | null
  }> {
    const token = generateSecureToken()
    const emailHash = hashForLookup(email)
    const normalizedEmail = email.toLowerCase().trim()
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS)
    const tokenHashed = hashToken(token)

    return this.em.transactional(async (transactionEm) => {
      const previous = await findOneWithDecryption(transactionEm, CustomerUserInvitation, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        emailHash,
        acceptedAt: null,
        cancelledAt: null,
        expiresAt: { $gt: new Date() },
      }, undefined, scope)
      const previousCustomerId = previous?.customerEntityId ?? null
      const previousPersonId = previous?.personEntityId ?? null
      await lockPortalCustomerReferences(transactionEm, scope, [previousCustomerId, previousPersonId, options.customerEntityId, options.personEntityId])
      // Dedupe: reuse an existing pending (not accepted, not cancelled, unexpired)
      // invitation for the same recipient instead of inserting a new row. This caps
      // row/token growth and keeps a single live token per concurrently-pending
      // (tenant, organization, email) tuple.
      const existing = await findOneWithDecryption(
        transactionEm,
        CustomerUserInvitation,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          emailHash,
          acceptedAt: null,
          cancelledAt: null,
          expiresAt: { $gt: new Date() },
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )

      if ((existing?.customerEntityId ?? null) !== previousCustomerId || (existing?.personEntityId ?? null) !== previousPersonId) {
        throw new CrudHttpError(409, { code: 'customer_reference_changed' })
      }
      if (existing && !existing.acceptedAt && !existing.cancelledAt && existing.expiresAt.getTime() > Date.now()) {
        if (options.invitedByCustomerUserId && (
          !options.customerEntityId
          || existing.customerEntityId !== options.customerEntityId
          || !existing.invitedByCustomerUserId
          || existing.invitedByUserId
        )) {
          throw new CustomerInvitationOwnershipConflictError()
        }
        if (
          existing.personEntityId && options.personEntityId
          && existing.personEntityId.toLowerCase() !== options.personEntityId.toLowerCase()
        ) {
          throw conflict('customer_accounts.errors.invitationLinkedToAnotherPerson')
        }
        const rollbackState: CustomerInvitationRollbackState = {
          email: existing.email,
          token: existing.token,
          customerEntityId: existing.customerEntityId ?? null,
          personEntityId: existing.personEntityId ?? null,
          roleIdsJson: [...(existing.roleIdsJson ?? [])],
          invitedByUserId: existing.invitedByUserId ?? null,
          invitedByCustomerUserId: existing.invitedByCustomerUserId ?? null,
          displayName: existing.displayName ?? null,
          expiresAt: new Date(existing.expiresAt),
        }
        existing.email = normalizedEmail
        existing.token = tokenHashed
        existing.customerEntityId = options.customerEntityId || null
        // Keep the CRM person link and the recipient's display name when the
        // re-invite does not carry them: the portal invite route and the admin users
        // page only ever know the company, so overwriting with null would strip an
        // invitation raised from a person card off that person's account-status card
        // and drop the personalization from the invitation email (#5499).
        existing.personEntityId = existing.personEntityId || options.personEntityId || null
        existing.roleIdsJson = options.roleIds
        existing.invitedByUserId = options.invitedByUserId || null
        existing.invitedByCustomerUserId = options.invitedByCustomerUserId || null
        existing.displayName = options.displayName || existing.displayName || null
        existing.expiresAt = expiresAt
        await transactionEm.flush()
        return { invitation: existing, rawToken: token, reused: true, rollbackState }
      }

      const invitation = transactionEm.create(CustomerUserInvitation, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        email: normalizedEmail,
        emailHash,
        token: tokenHashed,
        customerEntityId: options.customerEntityId || null,
        personEntityId: options.personEntityId || null,
        roleIdsJson: options.roleIds,
        invitedByUserId: options.invitedByUserId || null,
        invitedByCustomerUserId: options.invitedByCustomerUserId || null,
        displayName: options.displayName || null,
        expiresAt,
        createdAt: new Date(),
      } as RequiredEntityData<CustomerUserInvitation>)
      await transactionEm.persist(invitation).flush()
      return { invitation, rawToken: token, reused: false, rollbackState: null }
    })
  }

  async rollbackInvitation(
    invitation: CustomerUserInvitation,
    rollbackState: CustomerInvitationRollbackState | null,
    expectedToken: string = invitation.token,
  ): Promise<void> {
    if (!invitation.tenantId || !invitation.organizationId || !expectedToken) return
    await this.em.transactional(async (transactionEm) => {
      const scope = { tenantId: invitation.tenantId, organizationId: invitation.organizationId }
      await lockPortalCustomerReferences(transactionEm, scope, [invitation.customerEntityId, invitation.personEntityId, rollbackState?.customerEntityId, rollbackState?.personEntityId])
      const pending = await findOneWithDecryption(transactionEm, CustomerUserInvitation, {
        id: invitation.id,
        ...scope,
        token: expectedToken,
        acceptedAt: null,
        cancelledAt: null,
        expiresAt: { $gt: new Date() },
      }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
      if (!pending) return
      if (pending.customerEntityId !== invitation.customerEntityId || pending.personEntityId !== invitation.personEntityId) {
        throw new CrudHttpError(409, { code: 'customer_reference_changed' })
      }
      if (!rollbackState) {
        await transactionEm.remove(pending).flush()
        return
      }
      pending.email = rollbackState.email
      pending.token = rollbackState.token
      pending.customerEntityId = rollbackState.customerEntityId
      pending.personEntityId = rollbackState.personEntityId
      pending.roleIdsJson = [...rollbackState.roleIdsJson]
      pending.invitedByUserId = rollbackState.invitedByUserId
      pending.invitedByCustomerUserId = rollbackState.invitedByCustomerUserId
      pending.displayName = rollbackState.displayName
      pending.expiresAt = new Date(rollbackState.expiresAt)
      await transactionEm.flush()
    })
  }

  async findByToken(token: string): Promise<CustomerUserInvitation | null> {
    const tokenHashed = hashToken(token)
    const invitation = await findOneWithDecryption(
      this.em,
      CustomerUserInvitation,
      { token: tokenHashed } as any,
    )
    if (!invitation) return null
    if (invitation.acceptedAt) return null
    if (invitation.cancelledAt) return null
    if (invitation.expiresAt.getTime() < Date.now()) return null
    return invitation
  }

  async cancelInvitation(
    invitationId: string,
    scope: { tenantId: string; organizationId: string },
  ): Promise<boolean> {
    if (!scope.tenantId || !scope.organizationId) return false
    return this.em.transactional(async (transactionEm) => {
      const invitation = await findOneWithDecryption(transactionEm, CustomerUserInvitation, {
        id: invitationId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }, undefined, scope)
      if (!invitation) return false
      const previousCustomerId = invitation.customerEntityId ?? null
      const previousPersonId = invitation.personEntityId ?? null
      await lockPortalCustomerReferences(transactionEm, scope, [previousCustomerId, previousPersonId])
      const cancelledAt = new Date()
      const changed = await transactionEm.nativeUpdate(CustomerUserInvitation, {
        customerEntityId: previousCustomerId,
        personEntityId: previousPersonId,
        id: invitationId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        acceptedAt: null,
        cancelledAt: null,
        expiresAt: { $gt: cancelledAt },
      }, { cancelledAt })
      return changed === 1
    })
  }

  async acceptInvitation(
    token: string,
    password: string,
    displayName: string,
    authorizePrivilegedRoles?: (
      inviterUserId: string,
      scope: { tenantId: string; organizationId: string },
      transactionEm?: EntityManager,
    ) => Promise<boolean>,
    beforeConsume?: (tenantId: string) => Promise<void>,
  ): Promise<{ user: CustomerUser; invitation: CustomerUserInvitation } | null> {
    const invitation = await this.findByToken(token)
    if (!invitation) return null
    if (!(await isCustomerTenantActive(this.em, invitation.tenantId))) return null

    await beforeConsume?.(invitation.tenantId)

    const passwordHash = await getPasswordHasher().hash(password)
    try {
      const result = await this.em.transactional(async (transactionEm) => {
        const scope = { tenantId: invitation.tenantId, organizationId: invitation.organizationId }
        await lockPortalCustomerReferences(transactionEm, scope, [invitation.customerEntityId, invitation.personEntityId])
        const customerEntityId = invitation.customerEntityId || null
        if (customerEntityId && !await isOwnedCompanyEntity(transactionEm, customerEntityId, scope)) {
          return null
        }
        const roleIds = Array.isArray(invitation.roleIdsJson) ? invitation.roleIdsJson : []
        const roles = roleIds.length > 0
          ? await findWithDecryption(
              transactionEm,
              CustomerRole,
              {
                id: { $in: roleIds },
                tenantId: invitation.tenantId,
                organizationId: invitation.organizationId,
                deletedAt: null,
              },
              { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } },
              scope,
            )
          : []
        if (roles.some((role) => role.customerAssignable === false)) {
          const inviterUserId = invitation.invitedByUserId
          if (!inviterUserId || !authorizePrivilegedRoles || !await authorizePrivilegedRoles(inviterUserId, scope, transactionEm)) {
            return null
          }
        }
        const acceptedAt = new Date()
        const changed = await transactionEm.nativeUpdate(CustomerUserInvitation, {
          id: invitation.id,
          tenantId: invitation.tenantId,
          organizationId: invitation.organizationId,
          token: hashToken(token),
          customerEntityId: invitation.customerEntityId ?? null,
          personEntityId: invitation.personEntityId ?? null,
          acceptedAt: null,
          cancelledAt: null,
          expiresAt: { $gt: acceptedAt },
        }, { acceptedAt })
        if (changed !== 1) return null

        const existingActiveUser = await findOneWithDecryption(
          transactionEm,
          CustomerUser,
          {
            tenantId: invitation.tenantId,
            emailHash: { $in: lookupHashCandidates(invitation.email) },
            deletedAt: null,
          },
          undefined,
          scope,
        )
        if (existingActiveUser) {
          if (existingActiveUser.organizationId !== scope.organizationId
            || !existingActiveUser.isActive || existingActiveUser.emailVerifiedAt
            || existingActiveUser.lastLoginAt || existingActiveUser.sessionsRevokedAt) {
            throw new CustomerInvitationEmailConflictError(invitation.email)
          }
          const retired = await transactionEm.nativeUpdate(CustomerUser, {
            id: existingActiveUser.id,
            ...scope,
            ...pendingSignup,
          }, { deletedAt: acceptedAt, isActive: false, passwordHash: null, sessionsRevokedAt: acceptedAt })
          if (retired !== 1) throw new CustomerInvitationEmailConflictError(invitation.email)
          await transactionEm.nativeUpdate(CustomerUserSession, {
            user: existingActiveUser.id,
            deletedAt: null,
          }, { deletedAt: acceptedAt })
        }

        const user = transactionEm.create(CustomerUser, {
          email: invitation.email,
          emailHash: hashForLookup(invitation.email),
          passwordHash,
          displayName: displayName || invitation.displayName || invitation.email,
          tenantId: invitation.tenantId,
          organizationId: invitation.organizationId,
          customerEntityId,
          personEntityId: invitation.personEntityId || null,
          isActive: true,
          emailVerifiedAt: acceptedAt,
          failedLoginAttempts: 0,
          createdAt: acceptedAt,
        })
        transactionEm.persist(user)

        for (const role of roles) {
          transactionEm.persist(transactionEm.create(CustomerUserRole, {
            user,
            role,
            createdAt: acceptedAt,
          }))
        }
        await transactionEm.flush()
        return { user, acceptedAt }
      })
      if (!result) return null
      invitation.acceptedAt = result.acceptedAt
      return { user: result.user, invitation }
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new CustomerInvitationEmailConflictError(invitation.email)
      }
      throw error
    }
  }
}
