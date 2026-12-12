import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  ConsentEvent,
  ConsentSubject,
  PasswordReset,
  Session,
  SidebarVariant,
  User,
  UserAcl,
  UserConsent,
  UserRole,
  UserSidebarPreference,
} from '../data/entities'
import { deriveConsentSubjectRef } from './consentIntegrity'
import { emailHashLookupValues } from './emailHash'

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

export function createAuthPrivacyHandler(em: EntityManager): PrivacyHandler {
  const findScopedUser = async (scope: PrivacyScope, userId: string): Promise<User | null> => {
    if (!UUID_RE.test(userId)) return null
    return findOneWithDecryption(
      em,
      User,
      { id: userId, ...userScopeWhere(scope) },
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
      const [roles, acls, consents, sessions, resets, sidebarPrefs, sidebarVariants, consentSubject] = await Promise.all([
        em.count(UserRole, { user: userId }),
        em.count(UserAcl, { user: userId, tenantId }),
        em.count(UserConsent, consentWhere),
        em.count(Session, { user: userId }),
        em.count(PasswordReset, { user: userId }),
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

      const [roles, acls, consents, sessions, resets, sidebarPrefs, sidebarVariants, consentSubject] = await Promise.all([
        findWithDecryption(em, UserRole, { user: userId }, { populate: ['role'] }, decryptScope),
        findWithDecryption(em, UserAcl, { user: userId, tenantId }, undefined, decryptScope),
        findWithDecryption(em, UserConsent, consentWhere, undefined, decryptScope),
        findWithDecryption(em, Session, { user: userId }, undefined, decryptScope),
        findWithDecryption(em, PasswordReset, { user: userId }, undefined, decryptScope),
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
  }
}
