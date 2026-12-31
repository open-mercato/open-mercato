import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { assertAccessIdentifier, type AccessSubject } from '@open-mercato/shared/lib/access'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import type { AccessScopeRelationshipBinding } from '../lib/declarations'
import { resolveAccessSubjectPrincipalId } from '../lib/principal'
import type { VisibilityPolicyRules } from '../lib/visibility'
import { RECORD_ASSIGNMENTS_REASSIGN_FEATURE } from './recordAssignmentFeatures'
import { createVisibilityPolicyLoader } from './visibilityPolicies'
import { tableHasColumn } from '../lib/tableColumns'

export const ACCESS_SCOPE_REASSIGN_DENIED_CODE = 'ACCESS_SCOPE_REASSIGN_DENIED'

export type OwnerColumnChange = { column: string; value: string | null }

export type OwnerChangeQuery = {
  entityId: string
  binding: AccessScopeRelationshipBinding
  changes: readonly OwnerColumnChange[]
  recordIds: readonly string[]
  subject: AccessSubject | null
}

export type OwnerChangeChecker = (container: AwilixContainer, query: OwnerChangeQuery) => Promise<void>

export type StoredOwnerRow = { organizationId: string | null; values: Record<string, string | null> }

export type OwnerChangeEnvironment = {
  loadPolicy(tenantId: string, entityId: string): Promise<VisibilityPolicyRules | null>
  resolveCallerUserId(principalId: string, tenantId: string): Promise<string | null>
  loadStored(entityId: string, recordId: string, columns: readonly string[], tenantId: string): Promise<StoredOwnerRow | null>
  hasReassignFeature(principalId: string, tenantId: string, organizationId: string | null): Promise<boolean>
  broadWriteOrganizations(principalId: string, feature: string, tenantId: string): Promise<readonly string[] | null>
}

function normalizeOwnerValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value
  return null
}

export function isOwnerTransitionFree(callerUserId: string | null, previous: string | null, next: string | null): boolean {
  if (previous === next) return true
  if (!callerUserId) return false
  const freeEnds = (value: string | null) => value === null || value === callerUserId
  return freeEnds(previous) && freeEnds(next)
}

async function reassignDenied(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(403, {
    error: translate('access_scopes.errors.ownerChangeDenied', 'You cannot change the owner of this record.'),
    code: ACCESS_SCOPE_REASSIGN_DENIED_CODE,
  })
}

export async function assertOwnerChangeAllowed(env: OwnerChangeEnvironment, query: OwnerChangeQuery): Promise<void> {
  const subject = query.subject
  if (!subject || subject.kind !== 'principal' || query.changes.length === 0) return
  const policy = await env.loadPolicy(subject.tenantId, query.entityId)
  if (!policy || !policy.write.restricted) return
  const principalId = resolveAccessSubjectPrincipalId(subject)
  const resolvedCaller = await env.resolveCallerUserId(principalId, subject.tenantId)
  const callerUserId = resolvedCaller ?? (subject.apiKeyId ? null : subject.userId)
  const columns = query.changes.map((change) => change.column)
  const targets: Array<StoredOwnerRow | null> = query.recordIds.length > 0
    ? await Promise.all(query.recordIds.map((recordId) => env.loadStored(query.entityId, recordId, columns, subject.tenantId)))
    : [null]
  let broadOrganizations: readonly string[] | null | undefined
  for (const stored of targets) {
    const free = query.changes.every((change) => isOwnerTransitionFree(
      callerUserId,
      normalizeOwnerValue(stored?.values[change.column] ?? null),
      normalizeOwnerValue(change.value),
    ))
    if (free) continue
    const organizationId = stored?.organizationId ?? subject.effectiveOrganizationId ?? null
    if (await env.hasReassignFeature(principalId, subject.tenantId, organizationId)) continue
    const broadFeature = query.binding.broadGrant?.write
    if (broadFeature) {
      if (broadOrganizations === undefined) {
        broadOrganizations = await env.broadWriteOrganizations(principalId, broadFeature, subject.tenantId)
      }
      if (broadOrganizations === null) continue
      if (organizationId !== null && broadOrganizations.includes(organizationId)) continue
    }
    throw await reassignDenied()
  }
}

type OwnerChangeRbac = {
  userHasAllFeatures?: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
  ) => Promise<boolean>
  resolveRelationshipBroadScope?: (
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ) => Promise<{ subjectId: string | null; organizations: readonly string[] | null }>
}

export function createOwnerChangeEnvironment(container: AwilixContainer): OwnerChangeEnvironment {
  const em = () => tryResolve<EntityManager>(container, 'em') ?? null
  const rbac = () => tryResolve<OwnerChangeRbac>(container, 'rbacService')
  const loadPolicy = createVisibilityPolicyLoader({
    resolveEm: em,
    resolveCache: () => tryResolve<CacheStrategy>(container, 'cache'),
  })
  return {
    loadPolicy,
    async resolveCallerUserId(principalId, tenantId) {
      const service = rbac()
      if (typeof service?.resolveRelationshipBroadScope !== 'function') return principalId
      return (await service.resolveRelationshipBroadScope(principalId, null, { tenantId })).subjectId
    },
    async loadStored(entityId, recordId, columns, tenantId) {
      const manager = em()
      if (!manager || typeof manager.getKysely !== 'function') {
        throw new Error('[internal] access_scopes owner checks require an EntityManager exposing getKysely()')
      }
      const table = resolveRegisteredEntityTableName(manager, entityId)
      if (!table) throw new Error(`[internal] access_scopes cannot resolve the table of ${entityId}`)
      const withOrganization = tableHasColumn(manager, table, 'organization_id')
      const selected = [...columns.map(assertAccessIdentifier), ...(withOrganization ? ['organization_id'] : [])]
      const database = manager.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
      const row = await database.selectFrom(table).select(selected)
        .where('id', '=', recordId)
        .where('tenant_id', '=', tenantId)
        .limit(1)
        .executeTakeFirst()
      if (!row) return null
      const values: Record<string, string | null> = {}
      for (const column of columns) values[column] = normalizeOwnerValue(row[column])
      return { organizationId: withOrganization ? normalizeOwnerValue(row.organization_id) : null, values }
    },
    async hasReassignFeature(principalId, tenantId, organizationId) {
      const service = rbac()
      if (typeof service?.userHasAllFeatures !== 'function') return false
      return service.userHasAllFeatures(principalId, [RECORD_ASSIGNMENTS_REASSIGN_FEATURE], {
        tenantId,
        organizationId,
        ...(organizationId === null ? { tenantWide: true } : {}),
      })
    },
    async broadWriteOrganizations(principalId, feature, tenantId) {
      const service = rbac()
      if (typeof service?.resolveRelationshipBroadScope !== 'function') return []
      return (await service.resolveRelationshipBroadScope(principalId, feature, { tenantId })).organizations
    },
  }
}

export const defaultCheckOwnerChange: OwnerChangeChecker = (container, query) =>
  assertOwnerChangeAllowed(createOwnerChangeEnvironment(container), query)
