import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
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
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { lockUserRoleWriterAuthorizationState } from './authorizationStateLocks'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  ConsentEvent,
  ConsentSubject,
  EmailChangeRequest,
  LoginToken,
  PasswordReset,
  Role,
  Session,
  SidebarVariant,
  User,
  UserAcl,
  UserConsent,
  UserRole,
  UserSidebarPreference,
} from '../data/entities'
import { computeConsentIntegrityHash, deriveConsentSubjectRef } from './consentIntegrity'
import { createConsentLogService, type ConsentLogService } from './consentLogService'
import { computeEmailHash, emailHashLookupValues } from './emailHash'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function userScopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function userErasureScopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

export function createAuthPrivacyHandler(
  em: EntityManager,
  cache?: CacheStrategy | null,
  consentLogService?: Pick<ConsentLogService, 'eraseConsentSubject'> | null,
): PrivacyHandler {
  const findScopedUser = async (
    scope: PrivacyScope,
    userId: string,
    targetEm: EntityManager = em,
  ): Promise<User | null> => {
    if (!UUID_RE.test(userId)) return null
    return findOneWithDecryption(
      targetEm,
      User,
      { id: userId, ...userScopeWhere(scope) },
      { refresh: true },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  }

  const findScopedUserForErasure = async (
    scope: PrivacyScope,
    userId: string,
    targetEm: EntityManager = em,
  ): Promise<User | null> => {
    if (!UUID_RE.test(userId)) return null
    return findOneWithDecryption(
      targetEm,
      User,
      { id: userId, ...userErasureScopeWhere(scope) },
      { refresh: true },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  }

  const protectedRolesWhere = (tenantId: string): FilterQuery<Role> => ({
    tenantId,
    minActiveHolders: { $gt: 0 },
    deletedAt: null,
  })

  const lockUserForErasure = async (
    tx: EntityManager,
    scope: PrivacyScope,
    userId: string,
  ): Promise<User | null> => {
    if (!await findScopedUserForErasure(scope, userId, tx)) return null
    const roles = await findWithDecryption(
      tx,
      Role,
      protectedRolesWhere(scope.tenantId),
      { orderBy: { id: 'asc' } },
      { tenantId: scope.tenantId, organizationId: null },
    )
    await lockUserRoleWriterAuthorizationState(tx, {
      userIds: [userId],
      roleIds: roles.map((role) => role.id),
    })
    return findScopedUserForErasure(scope, userId, tx)
  }

  const checkErasureBlockers = async (
    targetEm: EntityManager,
    scope: PrivacyScope,
    user: User,
  ): Promise<PrivacyEraseBlocker[]> => {
    const blockers: PrivacyEraseBlocker[] = []
    const subject: PrivacySubject = { kind: 'auth:user', id: user.id }
    if (user.kind && user.kind !== 'human') {
      blockers.push({
        table: 'users',
        count: 1,
        reason: 'protected_principal',
        subject,
        retainedUntil: null,
        canFallbackAnonymize: false,
        detailKey: 'data_exit.erasure.blockers.protectedPrincipal',
      })
      return blockers
    }

    const tenantId = user.tenantId ?? scope.tenantId
    if (!tenantId) return blockers

    const protectedRoles = await findWithDecryption(
      targetEm, Role, protectedRolesWhere(tenantId), { refresh: true }, { tenantId, organizationId: null },
    )
    for (const role of protectedRoles) {
      const minFloor = role.minActiveHolders ?? 0
      if (minFloor <= 0) continue
      const activeLinks = await targetEm.find(UserRole, {
        role: role.id,
        deletedAt: null,
        user: {
          deletedAt: null,
          isConfirmed: true,
          tenantId,
        },
      })
      const activeUserIds = new Set<string>()
      for (const link of activeLinks) {
        const ref = link.user as unknown as { id?: string } | string | null | undefined
        const uid = typeof ref === 'string' ? ref : ref?.id
        if (uid) activeUserIds.add(String(uid))
      }
      if (activeUserIds.has(user.id) && activeUserIds.size - 1 < minFloor) {
        blockers.push({
          table: 'user_roles',
          count: 1,
          reason: 'protected_role_floor',
          subject,
          retainedUntil: null,
          canFallbackAnonymize: false,
          detailKey: 'data_exit.erasure.blockers.protectedRoleFloor',
        })
        break
      }
    }
    return blockers
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const emails = getLookupValuesByKind(lookup, 'email')
      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (emails.length === 0 && userIds.length === 0) return []

      const found = new Map<string, PrivacySubject>()
      const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
      const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

      if (userIds.length > 0) {
        const byIds = await findWithDecryption(
          em,
          User,
          { id: { $in: userIds }, ...userScopeWhere(scope) },
          undefined,
          decryptScope,
        )
        for (const user of byIds) {
          found.set(user.id, { kind: 'auth:user', id: user.id })
        }
      }

      if (emails.length > 0) {
        const emailSet = new Set(emails)
        const hashCandidates = Array.from(new Set(emails.flatMap((email) => emailHashLookupValues(email))))
        const where: Record<string, unknown> = {
          tenantId: scope.tenantId,
          $and: [
            ...(scope.organizationId
              ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
              : []),
            {
              $or: [
                { email: { $in: emails } },
                ...(hashCandidates.length > 0 ? [{ emailHash: { $in: hashCandidates } }] : []),
              ],
            },
          ],
        }
        const byEmail = await findWithDecryption(em, User, where, undefined, decryptScope)
        for (const user of byEmail) {
          if (looksLikeEncryptedPayload(user.email)) {
            opts?.markScanIncomplete?.()
            continue
          }
          const decryptedEmail = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
          if (emailSet.has(decryptedEmail)) {
            found.set(user.id, { kind: 'auth:user', id: user.id })
          }
        }

        let lastId: string | null = null
        for (;;) {
          if (Date.now() >= deadline) {
            opts?.markScanIncomplete?.()
            break
          }
          const batch: User[] = await findWithDecryption(
            em,
            User,
            {
              ...userScopeWhere(scope),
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
              found.set(user.id, { kind: 'auth:user', id: user.id })
            }
          }
          if (batch.length < SCAN_BATCH_SIZE) break
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || request.subject.kind !== 'auth:user') {
        return { sections: [], files: 0 }
      }
      const user = await findScopedUser(request.scope, request.subject.id)
      if (!user) return { sections: [], files: 0 }

      const userId = user.id
      const tenantId = request.scope.tenantId
      const consentWhere: FilterQuery<UserConsent> = request.scope.organizationId
        ? { userId, tenantId, $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }
        : { userId, tenantId }
      const sidebarPrefWhere: FilterQuery<UserSidebarPreference> = {
        user: userId,
        $and: [
          { $or: [{ tenantId }, { tenantId: null }] },
          ...(request.scope.organizationId
            ? [{ $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }]
            : []),
        ],
      }
      const sidebarVariantWhere: FilterQuery<SidebarVariant> = {
        user: userId,
        $and: [
          { $or: [{ tenantId }, { tenantId: null }] },
          ...(request.scope.organizationId
            ? [{ $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }]
            : []),
        ],
      }
      const [roles, acls, consents, sessions, resets, loginTokens, emailChangeRequests, sidebarPrefs, sidebarVariants, consentSubject] = await Promise.all([
        em.count(UserRole, { user: userId }),
        em.count(UserAcl, { user: userId, tenantId }),
        em.count(UserConsent, consentWhere),
        em.count(Session, { user: userId }),
        em.count(PasswordReset, { user: userId }),
        em.count(LoginToken, { user: userId }),
        em.count(EmailChangeRequest, { user: userId }),
        em.count(UserSidebarPreference, sidebarPrefWhere),
        em.count(SidebarVariant, sidebarVariantWhere),
        findOneWithDecryption(
          em,
          ConsentSubject,
          { userId, tenantId } as FilterQuery<ConsentSubject>,
          undefined,
          { tenantId, organizationId: request.scope.organizationId },
        ),
      ])
      const subjectRef = consentSubject?.subjectSalt
        ? deriveConsentSubjectRef(consentSubject.subjectSalt, userId)
        : null
      const consentEvents = subjectRef
        ? await em.count(
            ConsentEvent,
            (request.scope.organizationId
              ? { subjectRef, tenantId, $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }
              : { subjectRef, tenantId }) as FilterQuery<ConsentEvent>,
          )
        : 0

      const sections = [
        { key: 'users', records: 1 },
        ...(roles > 0 ? [{ key: 'user_roles', records: roles }] : []),
        ...(acls > 0 ? [{ key: 'user_acls', records: acls }] : []),
        ...(consents > 0 ? [{ key: 'user_consents', records: consents }] : []),
        ...(consentEvents > 0 ? [{ key: 'consent_events', records: consentEvents }] : []),
        ...(sessions > 0 ? [{ key: 'sessions', records: sessions }] : []),
        ...(resets > 0 ? [{ key: 'password_resets', records: resets }] : []),
        ...(loginTokens > 0 ? [{ key: 'login_tokens', records: loginTokens }] : []),
        ...(emailChangeRequests > 0 ? [{ key: 'email_change_requests', records: emailChangeRequests }] : []),
        ...(sidebarPrefs > 0 ? [{ key: 'user_sidebar_preferences', records: sidebarPrefs }] : []),
        ...(sidebarVariants > 0 ? [{ key: 'sidebar_variants', records: sidebarVariants }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'auth:user') {
        return { sections: [] }
      }
      const user = await findScopedUser(request.scope, request.subject.id)
      if (!user) return { sections: [] }

      const userId = user.id
      const tenantId = request.scope.tenantId
      const decryptScope = { tenantId, organizationId: request.scope.organizationId }
      const consentWhere: FilterQuery<UserConsent> = request.scope.organizationId
        ? { userId, tenantId, $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }
        : { userId, tenantId }
      const sidebarPrefWhere: FilterQuery<UserSidebarPreference> = {
        user: userId,
        $and: [
          { $or: [{ tenantId }, { tenantId: null }] },
          ...(request.scope.organizationId
            ? [{ $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }]
            : []),
        ],
      }
      const sidebarVariantWhere: FilterQuery<SidebarVariant> = {
        user: userId,
        $and: [
          { $or: [{ tenantId }, { tenantId: null }] },
          ...(request.scope.organizationId
            ? [{ $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }]
            : []),
        ],
      }

      const [roles, acls, consents, sessions, resets, loginTokens, emailChangeRequests, sidebarPrefs, sidebarVariants, consentSubject] = await Promise.all([
        findWithDecryption(em, UserRole, { user: userId }, { populate: ['role'] }, decryptScope),
        findWithDecryption(em, UserAcl, { user: userId, tenantId }, undefined, decryptScope),
        findWithDecryption(em, UserConsent, consentWhere, undefined, decryptScope),
        findWithDecryption(em, Session, { user: userId }, undefined, decryptScope),
        findWithDecryption(em, PasswordReset, { user: userId }, undefined, decryptScope),
        findWithDecryption(em, LoginToken, { user: userId }, undefined, decryptScope),
        findWithDecryption(em, EmailChangeRequest, { user: userId }, undefined, decryptScope),
        findWithDecryption(em, UserSidebarPreference, sidebarPrefWhere, undefined, decryptScope),
        findWithDecryption(em, SidebarVariant, sidebarVariantWhere, undefined, decryptScope),
        findOneWithDecryption(em, ConsentSubject, { userId, tenantId } as FilterQuery<ConsentSubject>, undefined, decryptScope),
      ])
      const subjectRef = consentSubject?.subjectSalt
        ? deriveConsentSubjectRef(consentSubject.subjectSalt, userId)
        : null
      const consentEvents = subjectRef
        ? await findWithDecryption(
            em,
            ConsentEvent,
            (request.scope.organizationId
              ? { subjectRef, tenantId, $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }
              : { subjectRef, tenantId }) as FilterQuery<ConsentEvent>,
            { orderBy: { occurredAt: 'DESC' } },
            decryptScope,
          )
        : []

      const sections: PrivacyExportResult['sections'] = [
        {
          key: 'users',
          records: [
            {
              id: user.id,
              email: user.email,
              name: user.name ?? null,
              kind: user.kind,
              tenantId: user.tenantId ?? null,
              organizationId: user.organizationId ?? null,
              isConfirmed: user.isConfirmed,
              lastLoginAt: toIso(user.lastLoginAt),
              createdAt: toIso(user.createdAt),
              updatedAt: toIso(user.updatedAt),
              deletedAt: toIso(user.deletedAt),
            },
          ],
        },
      ]

      if (roles.length > 0) {
        sections.push({
          key: 'user_roles',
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
          key: 'user_acls',
          records: acls.map((entry) => ({
            id: entry.id,
            tenantId: entry.tenantId,
            features: entry.featuresJson ?? [],
            isSuperAdmin: entry.isSuperAdmin,
            organizations: entry.organizationsJson ?? null,
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (consents.length > 0) {
        sections.push({
          key: 'user_consents',
          records: consents.map((entry) => ({
            id: entry.id,
            consentType: entry.consentType,
            isGranted: entry.isGranted,
            grantedAt: toIso(entry.grantedAt),
            withdrawnAt: toIso(entry.withdrawnAt),
            source: entry.source ?? null,
            ipAddress: entry.ipAddress ?? null,
            documentId: entry.documentId ?? null,
            documentKind: entry.documentKind ?? null,
            documentVersion: entry.documentVersion ?? null,
            documentContentHash: entry.documentContentHash ?? null,
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (consentEvents.length > 0) {
        sections.push({
          key: 'consent_events',
          records: consentEvents.map((entry) => ({
            id: entry.id,
            consentType: entry.consentType,
            action: entry.action,
            occurredAt: toIso(entry.occurredAt),
            source: entry.source ?? null,
            ipAddress: entry.ipAddress ?? null,
            documentId: entry.documentId ?? null,
            documentKind: entry.documentKind ?? null,
            documentVersion: entry.documentVersion ?? null,
            documentContentHash: entry.documentContentHash ?? null,
            labelKey: entry.labelKey ?? null,
            labelHash: entry.labelHash ?? null,
            anonymizedAt: toIso(entry.anonymizedAt),
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (sessions.length > 0) {
        sections.push({
          key: 'sessions',
          records: sessions.map((entry) => ({
            id: entry.id,
            expiresAt: toIso(entry.expiresAt),
            lastUsedAt: toIso(entry.lastUsedAt),
            createdAt: toIso(entry.createdAt),
            deletedAt: toIso(entry.deletedAt),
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
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (loginTokens.length > 0) {
        sections.push({
          key: 'login_tokens',
          records: loginTokens.map((entry) => ({
            id: entry.id,
            tenantId: entry.tenantId,
            organizationId: entry.organizationId ?? null,
            expiresAt: toIso(entry.expiresAt),
            usedAt: toIso(entry.usedAt),
            sessionExpiresAt: toIso(entry.sessionExpiresAt),
            embedded: entry.embedded,
            redirectPath: entry.redirectPath ?? null,
            issuedBy: entry.issuedBy ?? null,
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (emailChangeRequests.length > 0) {
        sections.push({
          key: 'email_change_requests',
          records: emailChangeRequests.map((entry) => ({
            id: entry.id,
            tenantId: entry.tenantId ?? null,
            organizationId: entry.organizationId ?? null,
            newEmail: entry.newEmail,
            expiresAt: toIso(entry.expiresAt),
            usedAt: toIso(entry.usedAt),
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (sidebarPrefs.length > 0) {
        sections.push({
          key: 'user_sidebar_preferences',
          records: sidebarPrefs.map((entry) => ({
            id: entry.id,
            organizationId: entry.organizationId ?? null,
            locale: entry.locale,
            settings: entry.settingsJson ?? null,
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (sidebarVariants.length > 0) {
        sections.push({
          key: 'sidebar_variants',
          records: sidebarVariants.map((entry) => ({
            id: entry.id,
            organizationId: entry.organizationId ?? null,
            locale: entry.locale,
            name: entry.name,
            isActive: entry.isActive,
            settings: entry.settingsJson ?? null,
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      return { sections }
    },

    async lockSubject(
      request: PrivacyRequest,
      execution: PrivacyEraseExecutionContext,
    ): Promise<{ locked: boolean; blockers?: PrivacyEraseBlocker[] }> {
      const subject = request.subject
      if (subject?.kind !== 'auth:user' || !UUID_RE.test(subject.id)) return { locked: false }

      const lock = async (tx: EntityManager) => {
        const user = await lockUserForErasure(tx, request.scope, subject.id)
        if (!user) return { locked: false }
        const blockers = await checkErasureBlockers(tx, request.scope, user)
        if (blockers.length > 0) return { locked: false, blockers }

        await tx.nativeDelete(Session, { user: user.id })
        await tx.nativeDelete(LoginToken, { user: user.id, usedAt: null })
        await tx.nativeDelete(EmailChangeRequest, { user: user.id, usedAt: null })
        await tx.nativeUpdate(User, { id: user.id, ...userErasureScopeWhere(request.scope) }, { isConfirmed: false })
        return { locked: true }
      }
      return execution.withReceipt ? execution.withReceipt('lock', lock) : em.fork().transactional(lock)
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
        if (!request.subject || request.subject.kind !== 'auth:user') return emptyResult
        const user = await findScopedUserForErasure(request.scope, request.subject.id, ownerEm)
        if (!user) return emptyResult

        const mode = resolveEffectiveEraseMode(opts, 'delete')
        const blockers = await checkErasureBlockers(ownerEm, request.scope, user)
        if (blockers.length > 0) {
          return {
            ...emptyResult,
            blockers,
            tableBreakdown: blockers.map((b) => ({
              table: b.table,
              action: 'blocked' as const,
              count: b.count,
              reason: b.reason,
            })),
          }
        }

        const userId = user.id
        const tenantId = request.scope.tenantId
        const orgId = user.organizationId ?? null
        const consentWhere: FilterQuery<UserConsent> = request.scope.organizationId
          ? { userId, tenantId, $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }
          : { userId, tenantId }
        const sidebarPrefWhere: FilterQuery<UserSidebarPreference> = {
          user: userId,
          $and: [
            { $or: [{ tenantId }, { tenantId: null }] },
            ...(request.scope.organizationId
              ? [{ $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }]
              : []),
          ],
        }
        const sidebarVariantWhere: FilterQuery<SidebarVariant> = {
          user: userId,
          $and: [
            { $or: [{ tenantId }, { tenantId: null }] },
            ...(request.scope.organizationId
              ? [{ $or: [{ organizationId: request.scope.organizationId }, { organizationId: null }] }]
              : []),
          ],
        }

        const normalizedUserId = userId.toLowerCase()
        const [roles, acls, consents, sessions, resets, loginTokens, emailChangeRequests, sidebarPrefs, sidebarVariants, consentSubject] = await Promise.all([
          ownerEm.count(UserRole, { user: userId }),
          ownerEm.count(UserAcl, { user: userId, tenantId }),
          ownerEm.count(UserConsent, consentWhere),
          ownerEm.count(Session, { user: userId }),
          ownerEm.count(PasswordReset, { user: userId }),
          ownerEm.count(LoginToken, { user: userId }),
          ownerEm.count(EmailChangeRequest, { user: userId }),
          ownerEm.count(UserSidebarPreference, sidebarPrefWhere),
          ownerEm.count(SidebarVariant, sidebarVariantWhere),
          findOneWithDecryption(
            ownerEm,
            ConsentSubject,
            { userId: normalizedUserId, tenantId } as FilterQuery<ConsentSubject>,
            undefined,
            { tenantId, organizationId: null },
          ),
        ])
        const hasConsentSubject = Boolean(consentSubject)
        const consentSubjectRef = consentSubject?.subjectSalt
          ? deriveConsentSubjectRef(consentSubject.subjectSalt, normalizedUserId)
          : null
        const consentEvents = consentSubjectRef
          ? await ownerEm.count(
              ConsentEvent,
              { subjectRef: consentSubjectRef, tenantId } as FilterQuery<ConsentEvent>,
            )
          : 0

        const tableBreakdown: PrivacyEraseTableBreakdown[] = []
        const childCounts: Array<[string, number]> = [
          ['sessions', sessions],
          ['password_resets', resets],
          ['login_tokens', loginTokens],
          ['email_change_requests', emailChangeRequests],
          ['user_acls', acls],
          ['user_roles', roles],
          ['user_sidebar_preferences', sidebarPrefs],
          ['sidebar_variants', sidebarVariants],
          ...(hasConsentSubject ? ([['consent_subjects', 1], ['user_consents', consents]] as Array<[string, number]>) : []),
        ]
        let deletedCount = 0
        for (const [table, count] of childCounts) {
          if (count > 0) {
            tableBreakdown.push({ table, action: 'delete', count })
            deletedCount += count
          }
        }

        const retained: PrivacyEraseResult['retained'] = []
        if (hasConsentSubject) {
          if (consentEvents > 0) {
            retained.push({
              table: 'consent_events',
              count: consentEvents,
              reason: 'legal_retention',
              retainedUntil: null,
              subject: request.subject,
              disposition: 'independent_evidence',
            })
            tableBreakdown.push({
              table: 'consent_events',
              action: 'retain',
              count: consentEvents,
              reason: 'legal_retention',
            })
          }
        } else if (consents > 0) {
          retained.push({
            table: 'user_consents',
            count: consents,
            reason: 'legal_retention',
            retainedUntil: null,
            subject: request.subject,
            disposition: 'independent_evidence',
          })
          tableBreakdown.push({
            table: 'user_consents',
            action: 'retain',
            count: consents,
            reason: 'legal_retention',
          })
        }

        const userRef: PrivacyRecordRef = { entityType: 'auth:user', recordId: userId, organizationId: orgId }
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        let anonymizedCount = 0

        if (mode === 'hard_delete') {
          tableBreakdown.push({ table: 'users', action: 'delete', count: 1 })
          deletedCount += 1
          deletedRefs.push(userRef)
        } else {
          tableBreakdown.push({ table: 'users', action: 'anonymize', count: 1 })
          anonymizedCount += 1
          anonymizedRefs.push(userRef)
        }

        const touched = [...deletedRefs, ...anonymizedRefs]

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained,
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const now = new Date()
        const mutate = async (tx: EntityManager) => {
          const managed = await lockUserForErasure(tx, request.scope, userId)
          if (!managed) return null
          const rechecked = await checkErasureBlockers(tx, request.scope, managed)
          if (rechecked.length > 0) return rechecked

          await tx.nativeDelete(Session, { user: userId })
          await tx.nativeDelete(PasswordReset, { user: userId })
          await tx.nativeDelete(LoginToken, { user: userId })
          await tx.nativeDelete(EmailChangeRequest, { user: userId })
          await tx.nativeDelete(UserAcl, { user: userId, tenantId })
          await tx.nativeDelete(UserRole, { user: userId })
          await tx.nativeDelete(UserSidebarPreference, sidebarPrefWhere)
          await tx.nativeDelete(SidebarVariant, sidebarVariantWhere)

          if (hasConsentSubject) {
            const activeConsentLogService = consentLogService ?? createConsentLogService(tx)
            await activeConsentLogService.eraseConsentSubject({ userId, tenantId, tx })
          } else {
            // Scrub Art. 7(1) consent proof PII and recompute HMAC integrity hash for legacy UserConsent-only rows.
            const consentRows = await tx.find(UserConsent, consentWhere)
            for (const consent of consentRows) {
              consent.ipAddress = null
              consent.source = null
              consent.integrityHash = computeConsentIntegrityHash({
                userId: consent.userId,
                consentType: consent.consentType,
                isGranted: consent.isGranted,
                grantedAt: consent.grantedAt,
                withdrawnAt: consent.withdrawnAt,
                ipAddress: null,
                source: null,
              })
            }
          }

          if (mode === 'hard_delete') {
            await tx.flush()
            await tx.nativeDelete(User, { id: userId, ...userErasureScopeWhere(request.scope) })
          } else {
            const placeholderEmail = `erased+${userId}@erased.invalid`
            managed.email = placeholderEmail
            managed.emailHash = computeEmailHash(placeholderEmail)
            managed.name = null
            managed.passwordHash = null
            managed.isConfirmed = false
            managed.deletedAt = managed.deletedAt ?? now
            managed.anonymizedAt = now
            await tx.flush()
          }
          return [] as PrivacyEraseBlocker[]
        }
        const txBlockers = ownerTx ? await mutate(ownerTx) : await em.fork().transactional(mutate)

        if (txBlockers === null) return emptyResult
        if (txBlockers.length > 0) {
          return {
            ...emptyResult,
            blockers: txBlockers,
            tableBreakdown: txBlockers.map((b) => ({
              table: b.table,
              action: 'blocked' as const,
              count: b.count,
              reason: b.reason,
            })),
          }
        }

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained,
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
      const rootRef = opts.dryRun || request.subject?.kind !== 'auth:user'
        ? undefined
        : result.touched.find((ref) => ref.entityType === 'auth:user' && ref.recordId === request.subject?.id)
      if (cache && rootRef && !result.blockers?.length) {
        await invalidateCrudCache(
          { resolve: () => cache } as never,
          'auth.user',
          { id: rootRef.recordId, organizationId: rootRef.organizationId, tenantId: request.scope.tenantId },
          request.scope.tenantId,
          'privacy_erase',
          ['auth.users'],
        ).catch((error: unknown) => {
          getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.privacy_cache_invalidation_failed' })
        })
      }

      return result
    },
  }
}
