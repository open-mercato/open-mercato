import type { FilterQuery } from '@mikro-orm/core'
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
  ScimProvisioningLog,
  SsoIdentity,
  SsoRoleGrant,
  SsoUserDeactivation,
} from '../data/entities'

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function ssoScopeWhere(scope: PrivacyScope): Record<string, unknown> {
  const tenantCondition = { $or: [{ tenantId: scope.tenantId }, { tenantId: null }] }
  if (!scope.organizationId) return tenantCondition
  return {
    $and: [tenantCondition, { organizationId: scope.organizationId }],
  }
}

export async function deleteSsoDataForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<{
  identities: SsoIdentity[]
  roleGrants: SsoRoleGrant[]
  deactivations: SsoUserDeactivation[]
  scimLogs: ScimProvisioningLog[]
}> {
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const where = { ...ssoScopeWhere(scope), userId }
  const [identities, roleGrants, deactivations] = await Promise.all([
    findWithDecryption(em, SsoIdentity, where, { orderBy: { createdAt: 'asc' } }, decryptScope),
    findWithDecryption(em, SsoRoleGrant, where, { orderBy: { createdAt: 'asc' } }, decryptScope),
    findWithDecryption(em, SsoUserDeactivation, where, { orderBy: { createdAt: 'asc' } }, decryptScope),
  ])

  const scimOrClauses: Record<string, unknown>[] = []
  const identityIds = identities.map((row) => row.id)
  if (identityIds.length > 0) {
    scimOrClauses.push({ resourceId: { $in: identityIds } })
  }
  for (const identity of identities) {
    if (identity.externalId) {
      scimOrClauses.push({
        ssoConfigId: identity.ssoConfigId,
        scimExternalId: identity.externalId,
      })
    }
  }

  const scimLogs =
    scimOrClauses.length > 0
      ? await findWithDecryption(
          em,
          ScimProvisioningLog,
          { $and: [ssoScopeWhere(scope), { $or: scimOrClauses }] } as FilterQuery<ScimProvisioningLog>,
          { orderBy: { createdAt: 'asc' } },
          decryptScope,
        )
      : []

  return { identities, roleGrants, deactivations, scimLogs }
}

export function createSsoPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || request.subject.kind !== 'auth:user' || !request.scope.tenantId) {
        return { sections: [], files: 0 }
      }
      const data = await deleteSsoDataForUser(em, request.scope, request.subject.id)
      const sections = [
        ...(data.identities.length > 0 ? [{ key: 'sso_identities', records: data.identities.length }] : []),
        ...(data.roleGrants.length > 0 ? [{ key: 'sso_role_grants', records: data.roleGrants.length }] : []),
        ...(data.deactivations.length > 0 ? [{ key: 'sso_user_deactivations', records: data.deactivations.length }] : []),
        ...(data.scimLogs.length > 0 ? [{ key: 'scim_provisioning_log', records: data.scimLogs.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'auth:user' || !request.scope.tenantId) {
        return { sections: [] }
      }
      const data = await deleteSsoDataForUser(em, request.scope, request.subject.id)
      const sections: PrivacyExportResult['sections'] = []

      if (data.identities.length > 0) {
        sections.push({
          key: 'sso_identities',
          records: data.identities.map((identity) => ({
            id: identity.id,
            ssoConfigId: identity.ssoConfigId,
            idpSubject: identity.idpSubject,
            idpEmail: identity.idpEmail,
            idpName: identity.idpName ?? null,
            idpGroups: identity.idpGroups ?? [],
            externalId: identity.externalId ?? null,
            provisioningMethod: identity.provisioningMethod,
            firstLoginAt: toIso(identity.firstLoginAt),
            lastLoginAt: toIso(identity.lastLoginAt),
            createdAt: toIso(identity.createdAt),
          })),
        })
      }

      if (data.roleGrants.length > 0) {
        sections.push({
          key: 'sso_role_grants',
          records: data.roleGrants.map((grant) => ({
            id: grant.id,
            ssoConfigId: grant.ssoConfigId,
            roleId: grant.roleId,
            createdAt: toIso(grant.createdAt),
          })),
        })
      }

      if (data.deactivations.length > 0) {
        sections.push({
          key: 'sso_user_deactivations',
          records: data.deactivations.map((row) => ({
            id: row.id,
            ssoConfigId: row.ssoConfigId,
            deactivatedAt: toIso(row.deactivatedAt),
            reactivatedAt: toIso(row.reactivatedAt),
            createdAt: toIso(row.createdAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.subject || request.subject.kind !== 'auth:user' || !request.scope.tenantId) {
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

      const data = await deleteSsoDataForUser(em, request.scope, request.subject.id)
      const touched: PrivacyRecordRef[] = [
        ...data.identities.map((row) => ({
          entityType: 'sso:sso_identity',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...data.roleGrants.map((row) => ({
          entityType: 'sso:sso_role_grant',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...data.deactivations.map((row) => ({
          entityType: 'sso:sso_user_deactivation',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...data.scimLogs.map((row) => ({
          entityType: 'sso:scim_provisioning_log',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
      ]

      const tableBreakdown: PrivacyEraseTableBreakdown[] = [
        ...(data.identities.length > 0 ? [{ table: 'sso_identities', action: 'delete' as const, count: data.identities.length }] : []),
        ...(data.roleGrants.length > 0 ? [{ table: 'sso_role_grants', action: 'delete' as const, count: data.roleGrants.length }] : []),
        ...(data.deactivations.length > 0 ? [{ table: 'sso_user_deactivations', action: 'delete' as const, count: data.deactivations.length }] : []),
        ...(data.scimLogs.length > 0 ? [{ table: 'scim_provisioning_log', action: 'delete' as const, count: data.scimLogs.length }] : []),
      ]

      if (opts.dryRun || touched.length === 0) {
        return {
          deleted: touched.length,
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
        if (data.scimLogs.length > 0) {
          await tx.nativeDelete(ScimProvisioningLog, { id: { $in: data.scimLogs.map((r) => r.id) } })
        }
        if (data.roleGrants.length > 0) {
          await tx.nativeDelete(SsoRoleGrant, { id: { $in: data.roleGrants.map((r) => r.id) } })
        }
        if (data.deactivations.length > 0) {
          await tx.nativeDelete(SsoUserDeactivation, { id: { $in: data.deactivations.map((r) => r.id) } })
        }
        if (data.identities.length > 0) {
          await tx.nativeDelete(SsoIdentity, { id: { $in: data.identities.map((r) => r.id) } })
        }
        return {
          deleted: touched.length,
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
