import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseExecutionContext,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import type { CustomerUserService } from '../services/customerUserService'
import type { CustomerSessionService } from '../services/customerSessionService'
import {
  CustomerUser,
  CustomerUserAcl,
  CustomerUserEmailVerification,
  CustomerUserInvitation,
  CustomerUserPasswordReset,
  CustomerUserRole,
  CustomerUserSession,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

export function createCustomerAccountsPrivacyHandler(
  em: EntityManager,
  deps: {
    customerUserService?: CustomerUserService | null
    customerSessionService?: CustomerSessionService | null
    cache?: CacheStrategy | null
  } = {},
): PrivacyHandler {
  const findScopedPortalUser = async (scope: PrivacyScope, userId: string, targetEm: EntityManager = em): Promise<CustomerUser | null> => {
    if (!UUID_RE.test(userId)) return null
    return findOneWithDecryption(
      targetEm,
      CustomerUser,
      { id: userId, ...scopeWhere(scope) },
      undefined,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const portalUserIds = getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id))
      const emails = getLookupValuesByKind(lookup, 'email')
      if (portalUserIds.length === 0 && emails.length === 0) return []

      const found = new Map<string, PrivacySubject>()
      const baseScope = scopeWhere(scope)
      const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
      const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

      if (portalUserIds.length > 0) {
        const direct = await findWithDecryption(
          em,
          CustomerUser,
          { id: { $in: portalUserIds }, ...baseScope },
          undefined,
          decryptScope,
        )
        for (const user of direct) {
          found.set(user.id, { kind: 'customer_accounts:user', id: user.id })
        }
      }

      if (emails.length > 0) {
        const emailSet = new Set(emails)
        const hashes = Array.from(new Set(emails.flatMap((email) => lookupHashCandidates(email))))
        const matches = await findWithDecryption(
          em,
          CustomerUser,
          {
            ...baseScope,
            $or: [
              { email: { $in: emails } },
              ...(hashes.length > 0 ? [{ emailHash: { $in: hashes } }] : []),
            ],
          },
          undefined,
          decryptScope,
        )
        for (const user of matches) {
          if (looksLikeEncryptedPayload(user.email)) {
            opts?.markScanIncomplete?.()
            continue
          }
          const decryptedEmail = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
          if (emailSet.has(decryptedEmail)) {
            found.set(user.id, { kind: 'customer_accounts:user', id: user.id })
          }
        }

        let lastId: string | null = null
        for (;;) {
          if (Date.now() >= deadline) {
            opts?.markScanIncomplete?.()
            break
          }
          const batch: CustomerUser[] = await findWithDecryption(
            em,
            CustomerUser,
            {
              ...baseScope,
              email: { $ne: null },
              emailHash: null,
              ...(lastId ? { id: { $gt: lastId } } : {}),
            },
            { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
            decryptScope,
          )
          if (batch.length === 0) break
          for (const user of batch) {
            lastId = user.id
            if (looksLikeEncryptedPayload(user.email)) {
              opts?.markScanIncomplete?.()
              continue
            }
            const decryptedEmail = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
            if (decryptedEmail && emailSet.has(decryptedEmail)) {
              found.set(user.id, { kind: 'customer_accounts:user', id: user.id })
            }
          }
          if (batch.length < SCAN_BATCH_SIZE) break
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || request.subject.kind !== 'customer_accounts:user') {
        return { sections: [], files: 0 }
      }
      const user = await findScopedPortalUser(request.scope, request.subject.id)
      if (!user) return { sections: [], files: 0 }

      const base = scopeWhere(request.scope)
      const emailHashes = typeof user.email === 'string' ? lookupHashCandidates(user.email) : []

      const [sessions, roles, acls, verifications, resets, invitations] = await Promise.all([
        em.count(CustomerUserSession, { user: user.id }),
        em.count(CustomerUserRole, { user: user.id }),
        em.count(CustomerUserAcl, { user: user.id, tenantId: request.scope.tenantId }),
        em.count(CustomerUserEmailVerification, { user: user.id }),
        em.count(CustomerUserPasswordReset, { user: user.id }),
        emailHashes.length > 0
          ? em.count(CustomerUserInvitation, { ...base, emailHash: { $in: emailHashes } })
          : Promise.resolve(0),
      ])

      const sections = [
        { key: 'portal_user', records: 1 },
        ...(sessions > 0 ? [{ key: 'sessions', records: sessions }] : []),
        ...(roles > 0 ? [{ key: 'roles', records: roles }] : []),
        ...(acls > 0 ? [{ key: 'acls', records: acls }] : []),
        ...(verifications > 0 ? [{ key: 'email_verifications', records: verifications }] : []),
        ...(resets > 0 ? [{ key: 'password_resets', records: resets }] : []),
        ...(invitations > 0 ? [{ key: 'invitations', records: invitations }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'customer_accounts:user') {
        return { sections: [] }
      }
      const user = await findScopedPortalUser(request.scope, request.subject.id)
      if (!user) return { sections: [] }

      const base = scopeWhere(request.scope)
      const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
      const emailHashes = typeof user.email === 'string' ? lookupHashCandidates(user.email) : []

      const [sessions, roles, acls, verifications, resets, invitations] = await Promise.all([
        findWithDecryption(em, CustomerUserSession, { user: user.id }, undefined, decryptScope),
        findWithDecryption(em, CustomerUserRole, { user: user.id }, { populate: ['role'] }, decryptScope),
        findWithDecryption(em, CustomerUserAcl, { user: user.id, tenantId: request.scope.tenantId }, undefined, decryptScope),
        findWithDecryption(em, CustomerUserEmailVerification, { user: user.id }, undefined, decryptScope),
        findWithDecryption(em, CustomerUserPasswordReset, { user: user.id }, undefined, decryptScope),
        emailHashes.length > 0
          ? findWithDecryption(em, CustomerUserInvitation, { ...base, emailHash: { $in: emailHashes } }, undefined, decryptScope)
          : Promise.resolve([]),
      ])

      const sections: PrivacyExportResult['sections'] = [
        {
          key: 'portal_user',
          records: [
            {
              id: user.id,
              tenantId: user.tenantId,
              organizationId: user.organizationId,
              email: user.email,
              displayName: user.displayName ?? null,
              emailVerifiedAt: toIso(user.emailVerifiedAt),
              failedLoginAttempts: user.failedLoginAttempts,
              lockedUntil: toIso(user.lockedUntil),
              lastLoginAt: toIso(user.lastLoginAt),
              sessionsRevokedAt: toIso(user.sessionsRevokedAt),
              personEntityId: user.personEntityId ?? null,
              customerEntityId: user.customerEntityId ?? null,
              isActive: user.isActive,
              createdAt: toIso(user.createdAt),
              updatedAt: toIso(user.updatedAt),
              deletedAt: toIso(user.deletedAt),
            },
          ],
        },
      ]

      if (sessions.length > 0) {
        sections.push({
          key: 'sessions',
          records: sessions.map((session) => ({
            id: session.id,
            ipAddress: session.ipAddress ?? null,
            userAgent: session.userAgent ?? null,
            expiresAt: toIso(session.expiresAt),
            lastUsedAt: toIso(session.lastUsedAt),
            createdAt: toIso(session.createdAt),
            deletedAt: toIso(session.deletedAt),
          })),
        })
      }

      if (roles.length > 0) {
        sections.push({
          key: 'roles',
          records: roles.map((entry) => ({
            id: entry.id,
            roleId: typeof entry.role === 'string' ? entry.role : entry.role?.id ?? null,
            roleName: typeof entry.role === 'object' && entry.role ? entry.role.name ?? null : null,
            createdAt: toIso(entry.createdAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (acls.length > 0) {
        sections.push({
          key: 'acls',
          records: acls.map((entry) => ({
            id: entry.id,
            features: entry.featuresJson ?? [],
            isPortalAdmin: entry.isPortalAdmin,
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (verifications.length > 0) {
        sections.push({
          key: 'email_verifications',
          records: verifications.map((entry) => ({
            id: entry.id,
            purpose: entry.purpose,
            expiresAt: toIso(entry.expiresAt),
            usedAt: toIso(entry.usedAt),
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (resets.length > 0) {
        sections.push({
          key: 'password_resets',
          records: resets.map((entry) => ({
            id: entry.id,
            expiresAt: toIso(entry.expiresAt),
            usedAt: toIso(entry.usedAt),
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (invitations.length > 0) {
        sections.push({
          key: 'invitations',
          records: invitations.map((inv) => ({
            id: inv.id,
            email: inv.email,
            displayName: inv.displayName ?? null,
            expiresAt: toIso(inv.expiresAt),
            acceptedAt: toIso(inv.acceptedAt),
            cancelledAt: toIso(inv.cancelledAt),
            createdAt: toIso(inv.createdAt),
          })),
        })
      }

      const related: PrivacySubject[] = user.personEntityId
        ? [{ kind: 'customers:person', id: user.personEntityId }]
        : []

      return { sections, related: related.length > 0 ? related : undefined }
    },

    async lockSubject(
      request: PrivacyRequest,
      execution: PrivacyEraseExecutionContext,
    ): Promise<{ locked: boolean }> {
      if (!request.subject || request.subject.kind !== 'customer_accounts:user') {
        return { locked: false }
      }
      const subjectId = request.subject.id
      const lock = async (target: EntityManager, ownerTx?: EntityManager) => {
        const user = await findScopedPortalUser(request.scope, subjectId, target)
        if (!user) return { locked: false }

        if (deps.customerSessionService) {
          if (ownerTx) await deps.customerSessionService.revokeAllUserSessions(user.id, ownerTx)
          else await deps.customerSessionService.revokeAllUserSessions(user.id)
        } else {
          await target.nativeDelete(CustomerUserSession, { user: user.id })
        }
        await target.nativeUpdate(
          CustomerUser,
          { id: user.id, ...scopeWhere(request.scope) },
          { isActive: false, sessionsRevokedAt: new Date() },
        )
        return { locked: true }
      }
      return execution.withReceipt
        ? execution.withReceipt('lock', (tx) => lock(tx, tx))
        : lock(em)
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        const emptyResult: PrivacyEraseResult = {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          deletedRefs: [],
          anonymizedRefs: [],
          blockers: [],
          tableBreakdown: [],
        }
        if (!request.subject || request.subject.kind !== 'customer_accounts:user') return emptyResult
        const user = await findScopedPortalUser(request.scope, request.subject.id, ownerEm)
        if (!user) return emptyResult

        const mode = resolveEffectiveEraseMode(opts, 'anonymize')
        const base = scopeWhere(request.scope)
        const orgId = user.organizationId ?? null
        const emailHashes = typeof user.email === 'string' ? lookupHashCandidates(user.email) : []

        const [sessions, roles, acls, verifications, resets, invitations] = await Promise.all([
          ownerEm.count(CustomerUserSession, { user: user.id }),
          ownerEm.count(CustomerUserRole, { user: user.id }),
          ownerEm.count(CustomerUserAcl, { user: user.id, tenantId: request.scope.tenantId }),
          ownerEm.count(CustomerUserEmailVerification, { user: user.id }),
          ownerEm.count(CustomerUserPasswordReset, { user: user.id }),
          emailHashes.length > 0
            ? ownerEm.count(CustomerUserInvitation, { ...base, emailHash: { $in: emailHashes } })
            : Promise.resolve(0),
        ])

        const tableBreakdown: PrivacyEraseTableBreakdown[] = []
        const childCounts: Array<[string, number]> = [
          ['customer_user_sessions', sessions],
          ['customer_user_roles', roles],
          ['customer_user_acls', acls],
          ['customer_user_email_verifications', verifications],
          ['customer_user_password_resets', resets],
          ['customer_user_invitations', invitations],
        ]
        let deletedCount = 0
        for (const [table, count] of childCounts) {
          if (count > 0) {
            tableBreakdown.push({ table, action: 'delete', count })
            deletedCount += count
          }
        }

        const userRef: PrivacyRecordRef = {
          entityType: 'customer_accounts:customer_user',
          recordId: user.id,
          organizationId: orgId,
        }
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        let anonymizedCount = 0

        if (mode === 'hard_delete') {
          tableBreakdown.push({ table: 'customer_users', action: 'delete', count: 1 })
          deletedCount += 1
          deletedRefs.push(userRef)
        } else {
          tableBreakdown.push({ table: 'customer_users', action: 'anonymize', count: 1 })
          anonymizedCount += 1
          anonymizedRefs.push(userRef)
        }

        const touched = [...deletedRefs, ...anonymizedRefs]

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained: [],
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const userService = deps.customerUserService
        if (userService) {
          const mutateUser = mode === 'hard_delete'
            ? userService.hardDelete.bind(userService)
            : userService.anonymize.bind(userService)
          const applied = ownerTx
            ? await mutateUser(user.id, request.scope, ownerTx)
            : await mutateUser(user.id, request.scope)
          if (!applied) return emptyResult
        } else {
          const mutate = async (tx: EntityManager) => {
            await tx.nativeDelete(CustomerUserSession, { user: user.id })
            await tx.nativeDelete(CustomerUserEmailVerification, { user: user.id })
            await tx.nativeDelete(CustomerUserPasswordReset, { user: user.id })
            await tx.nativeDelete(CustomerUserRole, { user: user.id })
            await tx.nativeDelete(CustomerUserAcl, { user: user.id, tenantId: request.scope.tenantId })
            if (emailHashes.length > 0) {
              await tx.nativeDelete(CustomerUserInvitation, { ...base, emailHash: { $in: emailHashes } })
            }
            if (mode === 'hard_delete') {
              await tx.nativeDelete(CustomerUser, { id: user.id, ...base })
              return
            }
            const managed = await findScopedPortalUser(request.scope, user.id, tx)
            if (managed) {
              const now = new Date()
              const placeholderEmail = `erased+${user.id}@erased.invalid`
              managed.email = placeholderEmail
              managed.emailHash = lookupHashCandidates(placeholderEmail)[0] ?? placeholderEmail
              managed.passwordHash = null
              managed.personEntityId = null
              managed.displayName = 'Anonymized user'
              managed.isActive = false
              managed.deletedAt = managed.deletedAt ?? now
              managed.sessionsRevokedAt = now
              managed.anonymizedAt = now
              managed.failedLoginAttempts = 0
              managed.lockedUntil = null
              await tx.flush()
            }
          }
          if (ownerTx) await mutate(ownerTx)
          else await em.fork().transactional(mutate)
        }

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained: [],
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      const result = withReceipt ? await withReceipt('erase', erase) : await erase()
      const rootRef = opts.dryRun || request.subject?.kind !== 'customer_accounts:user'
        ? undefined
        : result.touched.find((ref) => ref.entityType === 'customer_accounts:customer_user' && ref.recordId === request.subject?.id)
      if (deps.cache && rootRef && !result.blockers?.length) {
        await invalidateCrudCache(
          { resolve: () => deps.cache } as never,
          'customer_accounts.user',
          { id: rootRef.recordId, organizationId: rootRef.organizationId, tenantId: request.scope.tenantId },
          request.scope.tenantId,
          'privacy_erase',
          ['customer_accounts.users'],
        ).catch((error: unknown) => {
          getTelemetryRuntime()?.reportError(error, {
            module: 'customer_accounts',
            code: 'customer_accounts.privacy_cache_invalidation_failed',
          })
        })
      }

      return result
    },
  }
}
