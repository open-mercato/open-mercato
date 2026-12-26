import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  assertActorCanAccessUserTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { PrivacyIdentifier, PrivacySubject } from '@open-mercato/shared/modules/privacy'
import type { SubjectErasurePreviewBlocker } from './subjectErasurePlanner'
import { DataExitError } from './tableJsonExporter'

const AUTH_USER_SUBJECT_KIND = 'auth:user'
const AUTH_USER_SUBJECT_KEY_PREFIX = 'subject:auth:user:'
const API_KEY_SUBJECT_PREFIX = 'api_key:'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type TenantOrganizationRow = {
  id: string
  ancestorIds?: string[] | null
}

export type AuthUserErasureGuardOperator = {
  actorUserId: string
  isApiKey?: boolean
  actorTenantId?: string | null
  actorOrganizationId?: string | null
  allowedOrganizationIds?: readonly string[] | null
  tenantId: string
  organizationId: string | null
}

export type AssertOperatorCanEraseAuthUserTargetsInput = {
  container: AwilixContainer
  em: EntityManager
  operator: AuthUserErasureGuardOperator
  subjects?: ReadonlyArray<Pick<PrivacySubject, 'kind' | 'id'>>
  subjectKeys?: readonly string[]
  identifiers?: ReadonlyArray<Pick<PrivacyIdentifier, 'kind' | 'value'>>
  requiredFeatures?: readonly string[]
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isApiKeyActor(operator: Pick<AuthUserErasureGuardOperator, 'actorUserId' | 'isApiKey'>): boolean {
  return operator.isApiKey === true || operator.actorUserId.trim().toLowerCase().startsWith(API_KEY_SUBJECT_PREFIX)
}

export function extractAuthUserTargetIds(input: {
  subjects?: ReadonlyArray<Pick<PrivacySubject, 'kind' | 'id'>>
  subjectKeys?: readonly string[]
  identifiers?: ReadonlyArray<Pick<PrivacyIdentifier, 'kind' | 'value'>>
}): string[] {
  const ids = new Set<string>()
  for (const subject of input.subjects ?? []) {
    if (subject.kind !== AUTH_USER_SUBJECT_KIND) continue
    const trimmed = typeof subject.id === 'string' ? subject.id.trim().toLowerCase() : ''
    if (UUID_RE.test(trimmed)) ids.add(trimmed)
  }
  for (const key of input.subjectKeys ?? []) {
    if (typeof key !== 'string' || !key.startsWith(AUTH_USER_SUBJECT_KEY_PREFIX)) continue
    const trimmed = key.slice(AUTH_USER_SUBJECT_KEY_PREFIX.length).trim().toLowerCase()
    if (UUID_RE.test(trimmed)) ids.add(trimmed)
  }
  for (const identifier of input.identifiers ?? []) {
    if (typeof identifier.kind !== 'string' || identifier.kind.trim().toLowerCase() !== 'user_id') continue
    const trimmed = typeof identifier.value === 'string' ? identifier.value.trim().toLowerCase() : ''
    if (UUID_RE.test(trimmed)) ids.add(trimmed)
  }
  return Array.from(ids)
}

function isUnrestrictedOrgList(organizations: readonly string[] | null | undefined): boolean {
  return organizations === null || organizations === undefined || organizations.includes('__all__')
}

function intersectAllowedIds(
  current: string[] | null,
  next: readonly string[] | null,
): string[] | null {
  if (next === null) return current
  const dedupedNext = Array.from(new Set(next))
  if (current === null) return dedupedNext
  const allowedSet = new Set(dedupedNext)
  return current.filter((id) => allowedSet.has(id))
}

function expandWithDescendants(
  ids: readonly string[],
  tenantOrganizations: readonly TenantOrganizationRow[] | null,
): string[] {
  const expanded = new Set(ids)
  if (!tenantOrganizations) return Array.from(expanded)
  for (const org of tenantOrganizations) {
    if (expanded.has(org.id) || (Array.isArray(org.ancestorIds) && org.ancestorIds.some((ancestor) => expanded.has(ancestor)))) {
      expanded.add(org.id)
    }
  }
  return Array.from(expanded)
}

async function loadTenantOrganizationsForGuard(
  em: EntityManager,
  tenantId: string | null,
): Promise<TenantOrganizationRow[] | null> {
  if (!tenantId) return null
  const forked = typeof em?.fork === 'function' ? em.fork() : null
  const queryEm = forked ?? em
  const connection = typeof queryEm?.getConnection === 'function' ? queryEm.getConnection() : null
  if (!connection || typeof connection.execute !== 'function') return null
  const rows = (await connection.execute(
    'select id, ancestor_ids as "ancestorIds" from organizations where tenant_id = ? and deleted_at is null',
    [tenantId],
  )) as Array<{ id: string; ancestorIds?: string[] | null }>
  return rows.map((row) => ({
    id: String(row.id),
    ancestorIds: Array.isArray(row.ancestorIds) ? row.ancestorIds.map(String) : null,
  }))
}

async function resolveAllowedOrganizationIds(input: {
  em: EntityManager
  rbacService: RbacService
  actorUserId: string
  actorTenantId: string | null
  aclOrganizations: readonly string[] | null | undefined
  operatorAllowedOrganizations: readonly string[] | null | undefined
  requiredFeatures?: readonly string[]
}): Promise<string[] | null> {
  const hasAclRestriction = !isUnrestrictedOrgList(input.aclOrganizations)
  const hasOperatorRestriction = !isUnrestrictedOrgList(input.operatorAllowedOrganizations)
  const resolveBoundFeatureAccess = input.rbacService.resolveFeatureOrganizationAccessWithEntityManager
  const hasFeatureAccessResolver =
    typeof resolveBoundFeatureAccess === 'function' ||
    typeof input.rbacService.resolveFeatureOrganizationAccess === 'function'
  const needsFeatureCheck =
    Boolean(input.requiredFeatures?.length) &&
    Boolean(input.actorTenantId) &&
    hasFeatureAccessResolver

  let tenantOrgs: TenantOrganizationRow[] | null = null
  let tenantOrgsLoaded = false
  const ensureTenantOrgs = async (): Promise<TenantOrganizationRow[] | null> => {
    if (!tenantOrgsLoaded) {
      tenantOrgsLoaded = true
      tenantOrgs = await loadTenantOrganizationsForGuard(input.em, input.actorTenantId)
    }
    return tenantOrgs
  }

  let allowedIds: string[] | null = null

  if (hasAclRestriction) {
    const orgs = await ensureTenantOrgs()
    allowedIds = intersectAllowedIds(allowedIds, expandWithDescendants(input.aclOrganizations!, orgs))
  }

  if (hasOperatorRestriction) {
    const orgs = await ensureTenantOrgs()
    allowedIds = intersectAllowedIds(allowedIds, expandWithDescendants(input.operatorAllowedOrganizations!, orgs))
  }

  if (needsFeatureCheck) {
    const featureAccess =
      typeof resolveBoundFeatureAccess === 'function'
        ? await resolveBoundFeatureAccess.call(
            input.rbacService,
            input.em,
            input.actorUserId,
            input.requiredFeatures!,
            { tenantId: input.actorTenantId },
          )
        : await input.rbacService.resolveFeatureOrganizationAccess(
            input.actorUserId,
            input.requiredFeatures!,
            { tenantId: input.actorTenantId },
          )
    if (!featureAccess.unrestricted) {
      const orgs = await ensureTenantOrgs()
      if (orgs !== null && typeof featureAccess.filterOrganizationIds === 'function') {
        allowedIds = intersectAllowedIds(allowedIds, featureAccess.filterOrganizationIds(orgs))
      } else {
        // Fail closed when feature access is organization-restricted and cannot be enumerated.
        allowedIds = []
      }
    }
  }

  return allowedIds
}

function extractCrudHttpErrorMessage(body: unknown): string | undefined {
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    const trimmed = (body as { error: string }).error.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  return undefined
}

/**
 * Enforces the same super-admin protection and tenant/organization user target
 * access checks used by `auth` user deletion (`assertActorCanModifySuperAdminUserTarget`
 * and `assertActorCanAccessUserTarget`) for every `auth:user` subject entering
 * Data Exit or Privacy subject erasure preview, submit, approve, reject, or retry.
 */
export async function assertOperatorCanEraseAuthUserTargets(
  input: AssertOperatorCanEraseAuthUserTargetsInput,
): Promise<void> {
  const targetUserIds = extractAuthUserTargetIds({
    subjects: input.subjects,
    subjectKeys: input.subjectKeys,
    identifiers: input.identifiers,
  })
  if (targetUserIds.length === 0) return

  const actorUserId = normalizeNullableString(input.operator.actorUserId)
  if (!actorUserId) {
    throw new DataExitError('erasure_forbidden', 'Authenticated operator is required to erase user accounts.')
  }

  const rbacService = tryResolve<RbacService>(input.container, 'rbacService')
  if (!rbacService || typeof rbacService.loadAcl !== 'function') {
    throw new DataExitError('erasure_forbidden', 'RBAC service unavailable to verify user erasure target permissions.')
  }

  const forkedEm = typeof input.em?.fork === 'function' ? input.em.fork() : null
  const guardEm = forkedEm ?? input.em
  const actorTenantId =
    input.operator.actorTenantId !== undefined
      ? normalizeNullableString(input.operator.actorTenantId)
      : normalizeNullableString(input.operator.tenantId)
  const actorOrganizationId =
    input.operator.actorOrganizationId !== undefined
      ? normalizeNullableString(input.operator.actorOrganizationId)
      : normalizeNullableString(input.operator.organizationId)

  const apiKey = isApiKeyActor(input.operator)
  const loadBound = rbacService.loadAclWithEntityManager
  const acl =
    typeof loadBound === 'function'
      ? await loadBound.call(rbacService, guardEm, actorUserId, {
          tenantId: actorTenantId,
          organizationId: actorOrganizationId,
        })
      : await rbacService.loadAcl(actorUserId, {
          tenantId: actorTenantId,
          organizationId: actorOrganizationId,
        })

  const actorIsSuperAdmin = !apiKey && acl?.isSuperAdmin === true
  if (actorIsSuperAdmin) return

  const allowedIds = await resolveAllowedOrganizationIds({
    em: guardEm,
    rbacService,
    actorUserId,
    actorTenantId,
    aclOrganizations: acl?.organizations,
    operatorAllowedOrganizations: input.operator.allowedOrganizationIds,
    requiredFeatures: input.requiredFeatures,
  })

  for (const targetUserId of targetUserIds) {
    try {
      await assertActorCanModifySuperAdminUserTarget({
        em: guardEm,
        rbacService,
        actorUserId,
        actorIsSuperAdmin: false,
        tenantId: actorTenantId,
        organizationId: actorOrganizationId,
        targetUserId,
      })
      await assertActorCanAccessUserTarget({
        em: guardEm,
        rbacService,
        actorUserId,
        actorIsSuperAdmin: false,
        tenantId: actorTenantId,
        organizationId: actorOrganizationId,
        organizationScope: { allowedIds },
        targetUserId,
      })
    } catch (error) {
      if (isCrudHttpError(error)) {
        const message = extractCrudHttpErrorMessage(error.body)
        if (error.status === 404) {
          throw new DataExitError('not_found', message ?? 'User not found')
        }
        throw new DataExitError('erasure_forbidden', message ?? 'Not authorized to access this user.')
      }
      throw error
    }
  }
}

type WorkerPrincipal = {
  actorUserId: string
  isApiKey: boolean
}

type ResolvedWorkerActorScope =
  | { ok: true; tenantId: string | null; organizationId: string | null }
  | { ok: false }

async function resolveWorkerActorScope(
  em: EntityManager,
  principal: WorkerPrincipal,
): Promise<ResolvedWorkerActorScope> {
  const forked = typeof em?.fork === 'function' ? em.fork() : null
  const queryEm = forked ?? em
  if (principal.isApiKey) {
    const trimmed = principal.actorUserId.trim()
    const rawKeyId = trimmed.toLowerCase().startsWith(API_KEY_SUBJECT_PREFIX)
      ? trimmed.slice(API_KEY_SUBJECT_PREFIX.length).trim()
      : trimmed
    if (!UUID_RE.test(rawKeyId)) return { ok: false }
    const connection = typeof queryEm?.getConnection === 'function' ? queryEm.getConnection() : null
    if (!connection || typeof connection.execute !== 'function') return { ok: false }
    const rows = (await connection.execute(
      'select tenant_id as "tenantId", organization_id as "organizationId" from api_keys where id = ? and deleted_at is null and (expires_at is null or expires_at > now()) limit 1',
      [rawKeyId],
    )) as Array<{ tenantId?: string | null; organizationId?: string | null }>
    const row = rows[0]
    if (!row) return { ok: false }
    return {
      ok: true,
      tenantId: normalizeNullableString(row.tenantId),
      organizationId: normalizeNullableString(row.organizationId),
    }
  }

  if (typeof queryEm?.findOne !== 'function') return { ok: false }
  const user = await queryEm.findOne(
    User,
    { id: principal.actorUserId, deletedAt: null } as FilterQuery<User>,
    { fields: ['id', 'tenantId', 'organizationId'] },
  )
  if (!user) return { ok: false }
  return {
    ok: true,
    tenantId: normalizeNullableString((user as { tenantId?: string | null }).tenantId),
    organizationId: normalizeNullableString((user as { organizationId?: string | null }).organizationId),
  }
}

/**
 * Worker-side preflight TOCTOU guard: before locking or mutating any data (and
 * on retries before `auth.users` completes), re-verifies that the exact
 * submitting principal (API key or human requester) and any independent
 * approver are still authorized to erase every `auth:user` target — blocking
 * targets promoted to superadmin or moved outside the caller's organizations
 * after submission/approval.
 */
export async function verifyWorkerAuthUserErasureTargets(input: {
  container: AwilixContainer
  em: EntityManager
  tenantId: string
  organizationId: string | null
  requestedByUserId: string | null
  submittedByActorId?: string | null
  submittedByIsApiKey?: boolean
  approvedByUserId: string | null
  subjects?: ReadonlyArray<Pick<PrivacySubject, 'kind' | 'id'>>
  subjectKeys?: readonly string[]
  identifiers?: ReadonlyArray<Pick<PrivacyIdentifier, 'kind' | 'value'>>
  requiredFeatures?: readonly string[]
}): Promise<SubjectErasurePreviewBlocker[]> {
  const targetUserIds = extractAuthUserTargetIds({
    subjects: input.subjects,
    subjectKeys: input.subjectKeys,
    identifiers: input.identifiers,
  })
  if (targetUserIds.length === 0) return []

  const principals = new Map<string, WorkerPrincipal>()
  const addPrincipal = (actorId: string | null | undefined, isApiKey: boolean) => {
    const normalized = normalizeNullableString(actorId)
    if (!normalized) return
    const effectiveIsApiKey = isApiKey || normalized.toLowerCase().startsWith(API_KEY_SUBJECT_PREFIX)
    const key = `${effectiveIsApiKey ? 'key' : 'user'}:${normalized.toLowerCase()}`
    if (!principals.has(key)) {
      principals.set(key, { actorUserId: normalized, isApiKey: effectiveIsApiKey })
    }
  }

  const submittedActorId = normalizeNullableString(input.submittedByActorId)
  if (submittedActorId) {
    addPrincipal(submittedActorId, input.submittedByIsApiKey === true)
  } else {
    addPrincipal(input.requestedByUserId, false)
  }
  addPrincipal(input.approvedByUserId, false)

  const makeBlockers = (): SubjectErasurePreviewBlocker[] =>
    targetUserIds.map((id) => ({
      classId: 'auth.users',
      moduleId: 'auth',
      table: 'users',
      count: 1,
      reason: 'protected_principal',
      subject: { kind: AUTH_USER_SUBJECT_KIND, id },
      retainedUntil: null,
      canFallbackAnonymize: false,
      detailKey: 'data_exit.erasure.blockers.protectedPrincipal',
    }))

  if (principals.size === 0) return makeBlockers()

  for (const principal of principals.values()) {
    const actorScope = await resolveWorkerActorScope(input.em, principal)
    if (!actorScope.ok) return makeBlockers()
    try {
      await assertOperatorCanEraseAuthUserTargets({
        container: input.container,
        em: input.em,
        operator: {
          actorUserId: principal.actorUserId,
          isApiKey: principal.isApiKey,
          actorTenantId: actorScope.tenantId,
          actorOrganizationId: input.organizationId ?? actorScope.organizationId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        },
        subjects: targetUserIds.map((id) => ({ kind: AUTH_USER_SUBJECT_KIND, id })),
        requiredFeatures: input.requiredFeatures,
      })
    } catch (error) {
      if (error instanceof DataExitError && (error.code === 'erasure_forbidden' || error.code === 'not_found')) {
        return makeBlockers()
      }
      throw error
    }
  }

  return []
}
