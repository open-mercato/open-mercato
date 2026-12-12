import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyEraseTableBreakdown,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import {
  MfaChallenge,
  MfaRecoveryCode,
  MfaVerificationState,
  PrincipalType,
  SudoSession,
  UserMfaMethod,
} from '../data/entities'

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function principalTypeForSubjectKind(kind: string): PrincipalType | null {
  if (kind === 'auth:user') return PrincipalType.USER
  if (kind === 'customer_accounts:user') return PrincipalType.CUSTOMER_USER
  return null
}

function orgScopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

export async function deleteSecurityDataForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  principalType: PrincipalType = PrincipalType.USER,
): Promise<{
  methods: number
  recoveryCodes: number
  challenges: number
  verificationStates: number
  sudoSessions: number
}> {
  const methods = await em.nativeDelete(UserMfaMethod, {
    ...orgScopeWhere(scope),
    principalType,
    userId,
  })
  const recoveryCodes = await em.nativeDelete(MfaRecoveryCode, {
    tenantId: scope.tenantId,
    principalType,
    userId,
  })
  const challenges = await em.nativeDelete(MfaChallenge, {
    ...orgScopeWhere(scope),
    principalType,
    userId,
  })
  const verificationStates = await em.nativeDelete(MfaVerificationState, {
    tenantId: scope.tenantId,
    principalType,
    userId,
  })
  const sudoSessions =
    principalType === PrincipalType.USER
      ? await em.nativeDelete(SudoSession, {
          tenantId: scope.tenantId,
          userId,
        })
      : 0

  return {
    methods,
    recoveryCodes,
    challenges,
    verificationStates,
    sudoSessions,
  }
}

export function createSecurityPrivacyHandler(em: EntityManager): PrivacyHandler {
  const loadRows = async (request: PrivacyRequest) => {
    const subject = request.subject
    if (!subject || !request.scope.tenantId) return null
    const principalType = principalTypeForSubjectKind(subject.kind)
    if (!principalType) return null
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }

    const [methods, recoveryCodes, challenges, verificationStates, sudoSessions] = await Promise.all([
      findWithDecryption(
        em,
        UserMfaMethod,
        { ...orgScopeWhere(request.scope), principalType, userId: subject.id },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      ),
      findWithDecryption(
        em,
        MfaRecoveryCode,
        { tenantId: request.scope.tenantId, principalType, userId: subject.id },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      ),
      findWithDecryption(
        em,
        MfaChallenge,
        { ...orgScopeWhere(request.scope), principalType, userId: subject.id },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      ),
      findWithDecryption(
        em,
        MfaVerificationState,
        { tenantId: request.scope.tenantId, principalType, userId: subject.id },
        undefined,
        decryptScope,
      ),
      principalType === PrincipalType.USER
        ? findWithDecryption(
            em,
            SudoSession,
            { tenantId: request.scope.tenantId, userId: subject.id },
            { orderBy: { createdAt: 'asc' } },
            decryptScope,
          )
        : Promise.resolve([] as SudoSession[]),
    ])

    return { principalType, methods, recoveryCodes, challenges, verificationStates, sudoSessions }
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const data = await loadRows(request)
      if (!data) return { sections: [], files: 0 }
      const sections = [
        ...(data.methods.length > 0 ? [{ key: 'user_mfa_methods', records: data.methods.length }] : []),
        ...(data.recoveryCodes.length > 0 ? [{ key: 'mfa_recovery_codes', records: data.recoveryCodes.length }] : []),
        ...(data.challenges.length > 0 ? [{ key: 'mfa_challenges', records: data.challenges.length }] : []),
        ...(data.verificationStates.length > 0 ? [{ key: 'mfa_verification_states', records: data.verificationStates.length }] : []),
        ...(data.sudoSessions.length > 0 ? [{ key: 'sudo_sessions', records: data.sudoSessions.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const data = await loadRows(request)
      if (!data) return { sections: [] }
      const unusedRecoveryCodes = data.recoveryCodes.filter((code) => !code.isUsed).length
      const sections: PrivacyExportResult['sections'] = []

      if (data.methods.length > 0) {
        sections.push({
          key: 'user_mfa_methods',
          records: data.methods.map((method) => {
            const email =
              method.providerMetadata && typeof method.providerMetadata.email === 'string'
                ? method.providerMetadata.email
                : null
            return {
              id: method.id,
              type: method.type,
              label: method.label ?? null,
              email,
              isActive: method.isActive,
              createdAt: toIso(method.createdAt),
              lastUsedAt: toIso(method.lastUsedAt),
            }
          }),
        })
      }

      if (data.recoveryCodes.length > 0) {
        sections.push({
          key: 'mfa_recovery_codes',
          records: [{ unusedCount: unusedRecoveryCodes, totalCount: data.recoveryCodes.length }],
        })
      }

      if (data.sudoSessions.length > 0) {
        sections.push({
          key: 'sudo_sessions',
          records: data.sudoSessions.map((session) => ({
            id: session.id,
            challengeMethod: session.challengeMethod,
            targetIdentifier: session.targetIdentifier ?? null,
            verifiedAt: toIso(session.verifiedAt),
            expiresAt: toIso(session.expiresAt),
            createdAt: toIso(session.createdAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const data = await loadRows(request)
      if (!data || !request.subject) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown: [],
        }
      }

      const touched: PrivacyRecordRef[] = [
        ...data.methods.map((row) => ({
          entityType: 'security:user_mfa_method',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...data.recoveryCodes.map((row) => ({
          entityType: 'security:mfa_recovery_code',
          recordId: row.id,
          organizationId: null,
        })),
        ...data.challenges.map((row) => ({
          entityType: 'security:mfa_challenge',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...data.verificationStates.map((row) => ({
          entityType: 'security:mfa_verification_state',
          recordId: row.id,
          organizationId: null,
        })),
        ...data.sudoSessions.map((row) => ({
          entityType: 'security:sudo_session',
          recordId: row.id,
          organizationId: row.scopeOrganizationId ?? null,
        })),
      ]

      const tableBreakdown: PrivacyEraseTableBreakdown[] = [
        ...(data.methods.length > 0 ? [{ table: 'user_mfa_methods', action: 'delete' as const, count: data.methods.length }] : []),
        ...(data.recoveryCodes.length > 0 ? [{ table: 'mfa_recovery_codes', action: 'delete' as const, count: data.recoveryCodes.length }] : []),
        ...(data.challenges.length > 0 ? [{ table: 'mfa_challenges', action: 'delete' as const, count: data.challenges.length }] : []),
        ...(data.verificationStates.length > 0 ? [{ table: 'mfa_verification_states', action: 'delete' as const, count: data.verificationStates.length }] : []),
        ...(data.sudoSessions.length > 0 ? [{ table: 'sudo_sessions', action: 'delete' as const, count: data.sudoSessions.length }] : []),
      ]

      const total = touched.length
      if (opts.dryRun || total === 0) {
        return {
          deleted: total,
          anonymized: 0,
          retained: [],
          touched,
          deletedRefs: touched,
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown,
        }
      }

      const mutate = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
        await deleteSecurityDataForUser(tx, request.scope, request.subject!.id, data.principalType)
        return {
          deleted: total,
          anonymized: 0,
          retained: [],
          touched,
          deletedRefs: touched,
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown,
        }
      }

      if (opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', mutate)
      }
      return em.fork().transactional(mutate)
    },
  }
}
