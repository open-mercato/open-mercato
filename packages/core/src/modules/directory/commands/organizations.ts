import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandReplayScope,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { conflict, CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { organizationCreateSchema, organizationUpdateSchema } from '@open-mercato/core/modules/directory/data/validators'
import {
  findOrganizationParentCycle,
  lockOrganizationHierarchyForTenant,
  rebuildHierarchyForTenant,
} from '@open-mercato/core/modules/directory/lib/hierarchy'
import {
  enforceTenantSelection,
  normalizeTenantId,
  resolveIsSuperAdmin,
} from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { E } from '#generated/entities.ids.generated'
import type { CrudEmitContext, CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
  diffCustomFieldChanges,
} from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { extractUndoPayload, reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import {
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  requireId,
  buildChanges,
} from '@open-mercato/shared/lib/commands/helpers'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { toOptionalString } from '@open-mercato/shared/lib/string/coerce'
import {
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isAllOrganizationsSelection } from '@open-mercato/core/modules/directory/constants'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { slugify } from '@open-mercato/shared/lib/slugify'
import { allocateOrganizationSlug, isOrganizationSlugConflict } from '../lib/organizationSlug'

export const organizationCrudEvents: CrudEventsConfig = {
  module: 'directory',
  entity: 'organization',
  persistent: true,
  buildPayload: (ctx) => {
    const orgCtx = ctx as CrudEmitContext<Organization>
    return {
      id: orgCtx.identifiers.id,
      tenantId: tenantIdFromContext(orgCtx),
      organizationId: orgCtx.identifiers.id,
    }
  },
}

export const organizationCrudIndexer: CrudIndexerConfig = {
  entityType: E.directory.organization,
  buildUpsertPayload: (ctx) => {
    const orgCtx = ctx as CrudEmitContext<Organization>
    return {
      entityType: E.directory.organization,
      recordId: orgCtx.identifiers.id,
      organizationId: orgCtx.identifiers.id,
      tenantId: tenantIdFromContext(orgCtx),
    }
  },
  buildDeletePayload: (ctx) => {
    const orgCtx = ctx as CrudEmitContext<Organization>
    return {
      entityType: E.directory.organization,
      recordId: orgCtx.identifiers.id,
      organizationId: orgCtx.identifiers.id,
      tenantId: tenantIdFromContext(orgCtx),
    }
  },
}

type OrganizationTenantShape = {
  __tenantId?: unknown
  tenant?: string | { id?: unknown; getEntity?: () => { id?: unknown } }
  tenantId?: unknown
  tenant_id?: unknown
}

type SerializedOrganization = ReturnType<typeof serializeOrganization>

type ChildParentSnapshot = {
  childId: string
  parentId: string | null
}

type OrganizationUndoSnapshot = {
  id: string
  tenantId: string | null
  createdAt?: string | null
  name: string
  slug?: string | null
  logoUrl?: string | null
  logoPreserveAspectRatio?: boolean
  isActive: boolean
  parentId: string | null
  childParents: ChildParentSnapshot[]
  custom?: Record<string, unknown>
}

type OrganizationSnapshots = {
  view: SerializedOrganization
  undo: OrganizationUndoSnapshot
}

type OrganizationActorScope = {
  isUnrestricted: boolean
  tenantId: string | null
  allowedOrganizationIds: readonly string[] | null
  directlyGrantedOrganizationIds?: readonly string[]
  canManageDeletedTarget?: (target: { id: string; ancestorIds?: string[] | null }) => boolean
}

type AuthorizedOrganizationTarget = {
  organization: Organization
  tenantId: string
  scope: OrganizationActorScope
}

export function resolveTenantIdFromEntity(entity: Organization): string | null {
  const shape = entity as unknown as OrganizationTenantShape
  const cached = toOptionalString(shape.__tenantId)
  if (cached) return cached
  const tenantRef = shape.tenant
  if (typeof tenantRef === 'string') return tenantRef
  if (tenantRef && typeof tenantRef === 'object') {
    const direct = toOptionalString(tenantRef.id)
    if (direct) return direct
    if (typeof tenantRef.getEntity === 'function') {
      const nested = tenantRef.getEntity()
      const nestedId = nested ? toOptionalString(nested.id) : null
      if (nestedId) return nestedId
    }
  }
  const fallback = toOptionalString(shape.tenantId) || toOptionalString(shape.tenant_id)
  return fallback
}

const MANAGE_ORGANIZATIONS_FEATURE = 'directory.organizations.manage'
const organizationsLogger = createLogger('directory').child({ component: 'organizations-command' })

async function invalidateOrganizationTenantPermissionsCache(
  ctx: CommandRuntimeContext,
  tenantId: string | null | undefined,
): Promise<void> {
  if (!tenantId) return
  let rbac: Partial<RbacService> | null = null
  try {
    rbac = (ctx.container.resolve('rbacService') as Partial<RbacService> | null | undefined) ?? null
  } catch {
    return
  }
  if (typeof rbac?.invalidateTenantCache !== 'function') return
  try {
    await rbac.invalidateTenantCache(tenantId)
  } catch (err) {
    organizationsLogger.warn('Failed to invalidate tenant RBAC cache after organization mutation', { tenantId, err })
    reportTelemetryError(err, { module: 'directory', code: 'directory.organizations.rbac_cache_invalidation_failed' })
  }
}

async function narrowAllowedIdsByManageFeature(
  em: EntityManager,
  rbac: Partial<RbacService>,
  subject: string,
  tenantId: string,
  baseAllowedIds: readonly string[] | null,
): Promise<readonly string[] | null> {
  if (typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
    return baseAllowedIds
  }
  if (Array.isArray(baseAllowedIds) && baseAllowedIds.length === 0) {
    return []
  }
  const approvedIds = await resolveFeatureScopedOrganizationIds({
    em,
    rbac: { resolveFeatureOrganizationAccess: rbac.resolveFeatureOrganizationAccess.bind(rbac) },
    subject,
    tenantId,
    organizationIds: baseAllowedIds,
    requiredFeatures: [MANAGE_ORGANIZATIONS_FEATURE],
  })
  if (!approvedIds) return baseAllowedIds
  if (!baseAllowedIds) return approvedIds
  const approvedSet = new Set(approvedIds)
  return baseAllowedIds.filter((id) => approvedSet.has(id))
}

async function resolveOrganizationActorScope(ctx: CommandRuntimeContext): Promise<OrganizationActorScope> {
  if (ctx.systemActor === true && !ctx.auth) return { isUnrestricted: true, tenantId: null, allowedOrganizationIds: null }
  const tenantId = normalizeTenantId(ctx.auth?.tenantId ?? null) ?? null
  const isSuperAdmin = await resolveIsSuperAdmin(ctx)
  if (isSuperAdmin) return { isUnrestricted: true, tenantId, allowedOrganizationIds: null }
  if (!ctx.auth?.sub || !tenantId) {
    return { isUnrestricted: false, tenantId, allowedOrganizationIds: [] }
  }
  const em = ctx.container.resolve<EntityManager>('em')
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  if (ctx.organizationScope) {
    if (ctx.organizationScope.tenantId !== tenantId) {
      return { isUnrestricted: false, tenantId, allowedOrganizationIds: [] }
    }
    const allowedOrganizationIds = await narrowAllowedIdsByManageFeature(
      em,
      rbac,
      ctx.auth.sub,
      tenantId,
      ctx.organizationScope.allowedIds,
    )
    return {
      isUnrestricted: false,
      tenantId,
      allowedOrganizationIds,
    }
  }
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) {
    return { isUnrestricted: false, tenantId, allowedOrganizationIds: [] }
  }
  const acl = await rbac.loadAcl(ctx.auth.sub, { tenantId, organizationId: ctx.auth.orgId ?? null })
  if (!acl || (acl.organizations !== null && !Array.isArray(acl.organizations))) {
    return { isUnrestricted: false, tenantId, allowedOrganizationIds: [] }
  }
  if (
    typeof rbac.resolveFeatureOrganizationAccess !== 'function'
    && !authorizeFeatures([MANAGE_ORGANIZATIONS_FEATURE], {
      grantedFeatures: Array.isArray(acl.features) ? acl.features : [],
      unrestricted: acl.isSuperAdmin === true,
    })
  ) {
    return { isUnrestricted: false, tenantId, allowedOrganizationIds: [] }
  }
  const organizationScope = await resolveOrganizationScope({
    em,
    rbac: { loadAcl: async () => acl },
    auth: ctx.auth,
    tenantId,
  })
  const allowedOrganizationIds = await narrowAllowedIdsByManageFeature(
    em,
    rbac,
    ctx.auth.sub,
    tenantId,
    organizationScope.allowedIds,
  )
  return { isUnrestricted: false, tenantId, allowedOrganizationIds }
}

async function resolveLockedOrganizationActorScope(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  targetTenantId: string,
  options?: { readOnly?: boolean },
): Promise<OrganizationActorScope> {
  if (ctx.systemActor === true && !ctx.auth) return { isUnrestricted: true, tenantId: null, allowedOrganizationIds: null }
  const tenantId = normalizeTenantId(ctx.auth?.tenantId ?? null) ?? null
  if (!ctx.auth?.sub) throw notFound()

  const scopedEm = !options?.readOnly && typeof (em as { fork?: unknown }).fork === 'function'
    ? em.fork({ keepTransactionContext: true })
    : em
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  const acl = typeof rbac.loadAclWithEntityManager === 'function'
    ? await rbac.loadAclWithEntityManager(scopedEm, ctx.auth.sub, {
        tenantId,
        organizationId: ctx.auth.orgId ?? null,
      })
    : await rbac.loadAcl(ctx.auth.sub, {
        tenantId,
        organizationId: ctx.auth.orgId ?? null,
      })
  if (acl?.isSuperAdmin === true) return { isUnrestricted: true, tenantId, allowedOrganizationIds: null }
  if (tenantId !== targetTenantId || !acl) throw notFound()
  if (acl.organizations === null ? acl.features.length === 0 : !Array.isArray(acl.organizations)) {
    throw notFound()
  }

  const scope = await resolveOrganizationScope({
    em: scopedEm,
    rbac: { loadAcl: async () => acl },
    auth: { ...ctx.auth, isSuperAdmin: false },
    tenantId,
  })
  const requestIds = ctx.organizationScope
    ? ctx.organizationScope.tenantId === tenantId ? ctx.organizationScope.allowedIds : []
    : ctx.organizationIds?.length === 0 ? [] : null
  const currentIds = scope.allowedIds === null ? null : new Set(scope.allowedIds)
  let allowedOrganizationIds = requestIds === null
    ? scope.allowedIds
    : requestIds.filter((id) => currentIds === null || currentIds.has(id))
  let directlyGrantedOrganizationIds = Array.isArray(acl.organizations)
    ? normalizeGrantedOrganizationIds(acl.organizations)
    : []
  let canManageDeletedTarget: OrganizationActorScope['canManageDeletedTarget']

  const resolveFeatureAccess = typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function'
    ? () => rbac.resolveFeatureOrganizationAccessWithEntityManager(scopedEm, ctx.auth!.sub, [MANAGE_ORGANIZATIONS_FEATURE], { tenantId })
    : typeof rbac.resolveFeatureOrganizationAccess === 'function'
      ? () => rbac.resolveFeatureOrganizationAccess(ctx.auth!.sub, [MANAGE_ORGANIZATIONS_FEATURE], { tenantId })
      : null

  if (resolveFeatureAccess) {
    const access = await resolveFeatureAccess()
    if (!access.unrestricted) {
      if (Array.isArray(allowedOrganizationIds) && allowedOrganizationIds.length === 0) {
        allowedOrganizationIds = []
      } else {
        const candidateFilter: FilterQuery<Organization> = {
          tenant: tenantId,
          deletedAt: null,
          ...(allowedOrganizationIds ? { id: { $in: [...allowedOrganizationIds] } } : {}),
        }
        const organizations = await scopedEm.find(Organization, candidateFilter, { fields: ['id', 'ancestorIds'] })
        const candidates = organizations.map((organization) => ({
          id: String(organization.id),
          ancestorIds: Array.isArray(organization.ancestorIds) ? organization.ancestorIds : [],
        }))
        const approvedSet = new Set(access.filterOrganizationIds(candidates))
        allowedOrganizationIds = allowedOrganizationIds
          ? allowedOrganizationIds.filter((id) => approvedSet.has(id))
          : candidates.map(({ id }) => id).filter((id) => approvedSet.has(id))
      }
      directlyGrantedOrganizationIds = access.filterOrganizationIds(
        directlyGrantedOrganizationIds.map((id) => ({ id, ancestorIds: [] })),
      )
      canManageDeletedTarget = (target) => access.filterOrganizationIds([{
        id: target.id,
        ancestorIds: Array.isArray(target.ancestorIds) ? target.ancestorIds : [],
      }]).includes(target.id)
    }
  } else if (
    !authorizeFeatures([MANAGE_ORGANIZATIONS_FEATURE], {
      grantedFeatures: Array.isArray(acl.features) ? acl.features : [],
      unrestricted: false,
    })
  ) {
    throw notFound()
  }

  return {
    isUnrestricted: false,
    tenantId,
    allowedOrganizationIds,
    directlyGrantedOrganizationIds,
    ...(canManageDeletedTarget ? { canManageDeletedTarget } : {}),
  }
}

function assertOrganizationIdsInScope(
  scope: OrganizationActorScope,
  ids: Iterable<string | null>,
  additionallyAllowedIds?: ReadonlySet<string>,
): void {
  if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
  const allowedIds = new Set(scope.allowedOrganizationIds)
  for (const id of ids) {
    if (id && !allowedIds.has(id) && !additionallyAllowedIds?.has(id)) throw notFound()
  }
}

function normalizeGrantedOrganizationIds(ids: readonly string[]): string[] {
  const normalized = new Set<string>()
  for (const value of ids) {
    if (typeof value !== 'string') continue
    const id = value.trim()
    if (!id || isAllOrganizationsSelection(id)) continue
    normalized.add(id)
  }
  return Array.from(normalized)
}

function assertOrganizationCreateRootAccess(scope: OrganizationActorScope, parentId: string | null): void {
  if (scope.isUnrestricted || scope.allowedOrganizationIds === null || parentId) return
  throw notFound()
}

async function assertHierarchyAssignmentsInScope(
  em: EntityManager,
  scope: OrganizationActorScope,
  tenantId: string,
  childParents: ChildParentSnapshot[],
  additionallyAllowedIds?: ReadonlySet<string>,
): Promise<void> {
  if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
  assertOrganizationIdsInScope(scope, childParents.flatMap((entry) => [entry.childId, entry.parentId]), additionallyAllowedIds)
  const current = await loadChildParentSnapshots(em, tenantId, childParents.map((entry) => entry.childId))
  const desired = new Map(childParents.map((entry) => [entry.childId, entry.parentId]))
  assertOrganizationIdsInScope(scope, current
    .filter((entry) => entry.parentId !== desired.get(entry.childId))
    .map((entry) => entry.parentId), additionallyAllowedIds)
}

async function assertOrganizationReplayTargetInScope(
  em: EntityManager,
  scope: OrganizationActorScope,
  tenantId: string,
  targetId: string,
  recordedParentId: string | null,
  allowDeleted = true,
): Promise<void> {
  if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
  if (scope.allowedOrganizationIds.includes(targetId)) return
  if (!allowDeleted) throw notFound()
  const target = await findOneWithDecryption(em, Organization, {
    id: targetId,
    tenant: tenantId,
  } as FilterQuery<Organization>, { refresh: true }, { tenantId, organizationId: targetId })
  if (!target || !target.deletedAt) throw notFound()
  const ancestorIds = Array.isArray(target.ancestorIds) ? target.ancestorIds : []
  const canUseRecordedParent = Boolean(
    recordedParentId
    && scope.allowedOrganizationIds.includes(recordedParentId)
    && (ancestorIds.length === 0 || ancestorIds.includes(recordedParentId)),
  )
  if (scope.canManageDeletedTarget) {
    const effectiveAncestorIds = ancestorIds.length > 0
      ? ancestorIds
      : (canUseRecordedParent && recordedParentId ? [recordedParentId] : [])
    if (scope.canManageDeletedTarget({ id: targetId, ancestorIds: effectiveAncestorIds })) return
    throw notFound()
  }
  if (canUseRecordedParent) return
  if (scope.directlyGrantedOrganizationIds?.includes(targetId)) return
  throw notFound()
}

async function assertOrganizationReplayAccess(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  snapshot: OrganizationUndoSnapshot,
  tenantId: string,
  parentId: string | null,
  childParents: ChildParentSnapshot[],
  removingTarget = false,
  resolvedScope?: OrganizationActorScope,
  allowDeleted = true,
): Promise<void> {
  const scope = resolvedScope ?? await resolveLockedOrganizationActorScope(em, ctx, tenantId)
  if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
  await assertOrganizationReplayTargetInScope(em, scope, tenantId, snapshot.id, parentId, allowDeleted)
  const replayTargetIds = new Set<string>([snapshot.id])
  const current = await findOneWithDecryption(em, Organization,
    buildOrganizationUndoTargetFilter(snapshot.id, tenantId), { refresh: true }, { tenantId, organizationId: snapshot.id })
  if (!current || current.parentId !== parentId) {
    assertOrganizationIdsInScope(scope, [current?.parentId ?? null, parentId])
  }
  await assertHierarchyAssignmentsInScope(em, scope, tenantId, childParents, replayTargetIds)
  if (removingTarget) {
    const children = await findWithDecryption(em, Organization,
      { tenant: tenantId, parentId: snapshot.id, deletedAt: null }, undefined, { tenantId, organizationId: snapshot.id })
    assertOrganizationIdsInScope(scope, children.map((child) => String(child.id)))
  }
}

type OrganizationReplayCommandKind = 'create' | 'update' | 'delete'

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function resolveReplayInputRecord(
  input: unknown,
  logEntry: CommandUndoLogEntry,
): Record<string, unknown> | null {
  const direct = asRecord(input)
  if (direct) {
    if ('__redoInput' in direct) {
      const nested = asRecord(direct.__redoInput)
      if (nested) return nested
    }
    if (Object.keys(direct).length > 0) return direct
  }
  const payload = asRecord(logEntry.commandPayload)
  if (payload && '__redoInput' in payload) {
    const stored = asRecord(payload.__redoInput)
    if (stored) return stored
  }
  return direct
}

function readSnapshotStringField(snapshot: unknown, field: string): string | null {
  const record = asRecord(snapshot)
  if (!record) return null
  return toOptionalString(record[field])
}

function resolveOptionalCommandEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager | null {
  if (explicitEm && typeof (explicitEm as Partial<EntityManager>).findOne === 'function') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  const resolved = tryResolve<EntityManager>(ctx.container, 'em')
  return resolved && typeof resolved.findOne === 'function' ? resolved : null
}

async function resolveOrganizationReplayScope(
  commandKind: OrganizationReplayCommandKind,
  params: {
    operation: CommandReplayOperation
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em: unknown
  },
): Promise<CommandReplayScope> {
  const { operation, ctx, logEntry, em } = params
  const payload = extractUndoPayload<OrganizationUndoPayload>(logEntry)
  const before = payload?.before ?? null
  const after = payload?.after ?? null
  const primarySnapshot = commandKind === 'create'
    ? (after ?? logEntry.snapshotAfter ?? before ?? logEntry.snapshotBefore)
    : operation === 'undo'
      ? (before ?? logEntry.snapshotBefore ?? after ?? logEntry.snapshotAfter)
      : (after ?? before ?? logEntry.snapshotAfter ?? logEntry.snapshotBefore)
  const fallbackSnapshot = before ?? after ?? logEntry.snapshotBefore ?? logEntry.snapshotAfter

  const targetOrganizationId = readSnapshotStringField(primarySnapshot, 'id')
    ?? readSnapshotStringField(fallbackSnapshot, 'id')
    ?? toOptionalString(logEntry.resourceId)
  const logEntryTenantId = logEntry.tenantId === undefined
    ? normalizeTenantId(ctx.auth?.tenantId ?? null)
    : normalizeTenantId(logEntry.tenantId)
  const candidateTenantId = readSnapshotStringField(primarySnapshot, 'tenantId')
    ?? readSnapshotStringField(fallbackSnapshot, 'tenantId')
    ?? logEntryTenantId
    ?? null

  const actorTenantId = normalizeTenantId(ctx.auth?.tenantId ?? null)
  const canLookupLiveRow = !ctx.auth
    || Boolean(actorTenantId && candidateTenantId && candidateTenantId === actorTenantId)
    || (await resolveIsSuperAdmin(ctx))

  const resolvedEm = resolveOptionalCommandEm(ctx, em)
  let liveRow: Organization | null = null
  if (resolvedEm && targetOrganizationId && canLookupLiveRow) {
    const filter: FilterQuery<Organization> = candidateTenantId
      ? { id: targetOrganizationId, tenant: candidateTenantId } as FilterQuery<Organization>
      : { id: targetOrganizationId } as FilterQuery<Organization>
    liveRow = await findOneWithDecryption(
      resolvedEm,
      Organization,
      filter,
      undefined,
      { tenantId: candidateTenantId, organizationId: targetOrganizationId },
    )
  }

  const readExplicitNullableStringField = (
    value: unknown,
    field: string,
  ): { present: true; value: string | null } | { present: false } => {
    const rec = asRecord(value)
    if (!rec || !Object.prototype.hasOwnProperty.call(rec, field)) {
      return { present: false }
    }
    const raw = rec[field]
    if (raw === null) return { present: true, value: null }
    return { present: true, value: toOptionalString(raw) ?? null }
  }

  const tenantId = (liveRow ? resolveTenantIdFromEntity(liveRow) : null) ?? candidateTenantId
  const parentCandidates = [
    primarySnapshot,
    before,
    after,
    logEntry.snapshotBefore,
    logEntry.snapshotAfter,
  ]
  let snapshotParentResult: { present: true; value: string | null } | { present: false } = { present: false }
  for (const candidate of parentCandidates) {
    const res = readExplicitNullableStringField(candidate, 'parentId')
    if (res.present) {
      snapshotParentResult = res
      break
    }
  }
  const isRestoringOperation = (commandKind === 'delete' && operation === 'undo')
    || (commandKind === 'create' && operation === 'redo')
  const rawRecordedParentOrganizationId = snapshotParentResult.present
    ? snapshotParentResult.value
    : (toOptionalString(liveRow?.parentId) ?? null)
  const targetDeleted = liveRow
    ? liveRow.deletedAt != null
    : Boolean(resolvedEm && targetOrganizationId && canLookupLiveRow)

  if (commandKind === 'create' && rawRecordedParentOrganizationId === null) {
    return {
      tenantId,
      organizationId: null,
      tenantWide: true,
      includeDeletedOrganization: true,
      targetDeleted,
    }
  }

  const liveAncestorIds = Array.isArray(liveRow?.ancestorIds) ? liveRow.ancestorIds : []
  const recordedParentOrganizationId = (
    isRestoringOperation
    && rawRecordedParentOrganizationId
    && targetDeleted
    && (!liveRow || liveAncestorIds.length === 0 || liveAncestorIds.includes(rawRecordedParentOrganizationId))
  )
    ? rawRecordedParentOrganizationId
    : null

  return {
    tenantId,
    organizationId: targetOrganizationId,
    includeDeletedOrganization: true,
    recordedParentOrganizationId,
    targetDeleted,
  }
}

function organizationUpdateUndoChanges(
  before: OrganizationUndoSnapshot,
  after: OrganizationUndoSnapshot | null | undefined,
) {
  const expectedParents = after?.childParents && new Map(after.childParents.map(({ childId, parentId }) => [childId, parentId]))
  const childSnapshots = (before.childParents ?? []).filter(({ childId, parentId }) =>
    !expectedParents || (expectedParents.has(childId) && expectedParents.get(childId) !== parentId),
  )
  const fields = ['name', 'slug', 'logoUrl', 'logoPreserveAspectRatio', 'isActive', 'parentId'] as const
  const changedFields = fields.filter((field) => before[field] !== undefined && before[field] !== after?.[field])
  return { expectedParents, childSnapshots, changedFields }
}

async function verifyOrganizationReplayAccess(
  commandKind: OrganizationReplayCommandKind,
  params: {
    operation: CommandReplayOperation
    input: unknown
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em?: unknown
    readOnly?: boolean
  },
): Promise<void> {
  const { operation, input, ctx, logEntry, em, readOnly } = params
  if (ctx.systemActor === true && !ctx.auth) return
  if (!ctx.auth?.sub) throw forbidden('Forbidden')

  const effectiveEm = resolveOptionalCommandEm(ctx, em)
  if (!effectiveEm) throw forbidden('Forbidden')

  const payload = extractUndoPayload<OrganizationUndoPayload>(logEntry)
  if (commandKind === 'create') {
    const after = payload?.after ?? (operation === 'redo' ? resolveRedoSnapshot<OrganizationUndoSnapshot>(logEntry) : null)
    const childrenBefore = payload?.childrenBefore ?? []
    const tenantId = after?.tenantId ?? normalizeTenantId(logEntry.tenantId ?? null) ?? null
    if (!tenantId) throw forbidden('Forbidden')
    const scope = await resolveLockedOrganizationActorScope(effectiveEm, ctx, tenantId, { readOnly })
    if (!after) {
      if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
      throw forbidden('Forbidden')
    }
    assertOrganizationCreateRootAccess(scope, after.parentId)
    if (operation === 'undo') {
      await assertOrganizationReplayAccess(effectiveEm, ctx, after, tenantId, null, childrenBefore, true, scope)
    } else {
      const childParents = Array.isArray(after.childParents) ? after.childParents : []
      await assertOrganizationReplayAccess(
        effectiveEm,
        ctx,
        after,
        tenantId,
        after.parentId,
        childParents.map((entry) => ({ ...entry, parentId: after.id })),
        false,
        scope,
      )
    }
    return
  }

  if (commandKind === 'update') {
    const before = payload?.before ?? null
    const after = payload?.after ?? null
    const snapshot = operation === 'undo' ? before : (after ?? before)
    const tenantId = snapshot?.tenantId
      ?? after?.tenantId
      ?? before?.tenantId
      ?? normalizeTenantId(logEntry.tenantId ?? null)
      ?? null
    if (!tenantId) throw forbidden('Forbidden')
    const scope = await resolveLockedOrganizationActorScope(effectiveEm, ctx, tenantId, { readOnly })
    if (!snapshot) {
      if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
      throw forbidden('Forbidden')
    }
    if (operation === 'undo') {
      const { childSnapshots, changedFields } = organizationUpdateUndoChanges(snapshot, after)
      if (!changedFields.includes('parentId')) {
        // A later move must not make a rename depend on access to either parent.
        await assertOrganizationReplayTargetInScope(effectiveEm, scope, tenantId, snapshot.id, null, false)
        await assertHierarchyAssignmentsInScope(effectiveEm, scope, tenantId, childSnapshots, new Set([snapshot.id]))
        return
      }
      await assertOrganizationReplayAccess(
        effectiveEm,
        ctx,
        snapshot,
        tenantId,
        snapshot.parentId,
        childSnapshots,
        false,
        scope,
        false,
      )
      return
    }
    if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
    const inputRecord = resolveReplayInputRecord(input, logEntry)
    await assertOrganizationReplayTargetInScope(effectiveEm, scope, tenantId, snapshot.id, snapshot.parentId, false)
    const explicitInputId = inputRecord ? toOptionalString(inputRecord.id) : null
    if (explicitInputId && explicitInputId !== snapshot.id) {
      assertOrganizationIdsInScope(scope, [explicitInputId])
    }
    const targetId = explicitInputId ?? snapshot.id
    const parentProvided = inputRecord !== null && inputRecord.parentId !== undefined
    const explicitParentId = parentProvided ? toOptionalString(inputRecord.parentId) : null
    if (parentProvided) {
      const current = await findOneWithDecryption(
        effectiveEm,
        Organization,
        buildOrganizationUndoTargetFilter(targetId, tenantId),
        { refresh: true },
        { tenantId, organizationId: targetId },
      )
      assertOrganizationIdsInScope(scope, [current?.parentId ?? null, explicitParentId])
    }
    if (inputRecord !== null && inputRecord.childIds !== undefined) {
      const rawChildIds = Array.isArray(inputRecord.childIds)
        ? inputRecord.childIds.map((entry) => toOptionalString(entry)).filter((entry): entry is string => entry !== null)
        : []
      const normalizedChildIds = normalizeChildIds(rawChildIds, [targetId, parentProvided ? explicitParentId ?? '' : ''])
      const currentChildren = await findWithDecryption(
        effectiveEm,
        Organization,
        { tenant: tenantId, parentId: targetId, deletedAt: null },
        undefined,
        { tenantId, organizationId: targetId },
      )
      const desiredChildren = new Set(normalizedChildIds)
      await assertHierarchyAssignmentsInScope(
        effectiveEm,
        scope,
        tenantId,
        [
          ...normalizedChildIds.map((childId) => ({ childId, parentId: targetId })),
          ...currentChildren
            .filter((child) => !desiredChildren.has(String(child.id)))
            .map((child) => ({ childId: String(child.id), parentId: null })),
        ],
        new Set<string>([targetId]),
      )
    }
    return
  }

  const before = payload?.before ?? null
  const tenantId = before?.tenantId ?? normalizeTenantId(logEntry.tenantId ?? null) ?? null
  if (!tenantId) throw forbidden('Forbidden')
  const scope = await resolveLockedOrganizationActorScope(effectiveEm, ctx, tenantId, { readOnly })
  if (!before) {
    if (scope.isUnrestricted || scope.allowedOrganizationIds === null) return
    throw forbidden('Forbidden')
  }
  await assertOrganizationReplayAccess(
    effectiveEm,
    ctx,
    before,
    tenantId,
    operation === 'redo' ? null : before.parentId,
    operation === 'redo' ? [] : (before.childParents ?? []),
    operation === 'redo',
    scope,
  )
}

async function authorizeOrganizationReplay(
  commandKind: OrganizationReplayCommandKind,
  params: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  try {
    await verifyOrganizationReplayAccess(commandKind, {
      operation: params.operation,
      input: params.input,
      ctx: params.ctx,
      logEntry: params.logEntry,
      em: params.ctx.transactionalEm,
    })
  } catch (err) {
    if (err instanceof CrudHttpError && (err.status === 403 || err.status === 404)) {
      throw forbidden('Forbidden')
    }
    throw err
  }
}

function buildOrganizationTargetFilter(
  id: string,
  scope: OrganizationActorScope,
): FilterQuery<Organization> | null {
  if (!scope.isUnrestricted && !scope.tenantId) return null
  assertOrganizationIdsInScope(scope, [id])
  return {
    id,
    deletedAt: null,
    ...(scope.isUnrestricted ? {} : { tenant: scope.tenantId }),
  } as FilterQuery<Organization>
}

async function loadAuthorizedOrganizationTarget(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
): Promise<AuthorizedOrganizationTarget> {
  const scope = await resolveOrganizationActorScope(ctx)
  const filter = buildOrganizationTargetFilter(id, scope)
  if (!filter) throw new CrudHttpError(404, { error: 'Not found' })
  const organization = await em.findOne(Organization, filter)
  if (!organization) throw new CrudHttpError(404, { error: 'Not found' })
  const tenantId = resolveTenantIdFromEntity(organization)
  if (!tenantId || (!scope.isUnrestricted && tenantId !== scope.tenantId)) {
    throw new CrudHttpError(404, { error: 'Not found' })
  }
  return { organization, tenantId, scope }
}

function buildOrganizationMutationFilter(
  id: string,
  tenantId: string,
): FilterQuery<Organization> {
  return {
    id,
    deletedAt: null,
    tenant: tenantId,
  } as FilterQuery<Organization>
}

async function assertOrganizationUndoTenantAccess(
  ctx: CommandRuntimeContext,
  targetTenantId: string,
): Promise<void> {
  const scope = await resolveOrganizationActorScope(ctx)
  if (!scope.isUnrestricted && scope.tenantId !== targetTenantId) {
    throw new CrudHttpError(404, { error: 'Not found' })
  }
}

function buildOrganizationUndoTargetFilter(
  id: string,
  tenantId: string,
): FilterQuery<Organization> {
  return { id, tenant: tenantId } as FilterQuery<Organization>
}

function serializeOrganization(entity: Organization, custom?: Record<string, unknown> | null) {
  return {
    id: String(entity.id),
    tenantId: resolveTenantIdFromEntity(entity),
    name: entity.name,
    slug: entity.slug ?? null,
    logoUrl: entity.logoUrl ?? null,
    logoPreserveAspectRatio: !!entity.logoPreserveAspectRatio,
    isActive: !!entity.isActive,
    parentId: entity.parentId ?? null,
    ancestorIds: Array.isArray(entity.ancestorIds) ? [...entity.ancestorIds] : [],
    childIds: Array.isArray(entity.childIds) ? [...entity.childIds] : [],
    descendantIds: Array.isArray(entity.descendantIds) ? [...entity.descendantIds] : [],
    createdAt: entity.createdAt ? entity.createdAt.toISOString() : null,
    updatedAt: entity.updatedAt ? entity.updatedAt.toISOString() : null,
    ...(custom && Object.keys(custom).length ? { custom } : {}),
  }
}

function captureOrganizationSnapshots(
  entity: Organization,
  childParents: ChildParentSnapshot[],
  custom?: Record<string, unknown> | null
): OrganizationSnapshots {
  const tenantId = resolveTenantIdFromEntity(entity)
  return {
    view: serializeOrganization(entity, custom),
    undo: {
      id: String(entity.id),
      tenantId,
      createdAt: entity.createdAt ? entity.createdAt.toISOString() : null,
      name: entity.name,
      slug: entity.slug ?? null,
      logoUrl: entity.logoUrl ?? null,
      logoPreserveAspectRatio: !!entity.logoPreserveAspectRatio,
      isActive: !!entity.isActive,
      parentId: entity.parentId ?? null,
      childParents: (childParents ?? []).map((entry) => ({
        childId: String(entry.childId),
        parentId: entry.parentId,
      })),
      ...(custom && Object.keys(custom).length ? { custom } : {}),
    },
  }
}

async function loadChildParentSnapshots(
  em: EntityManager,
  tenantId: string | null,
  childIds: Iterable<string>
): Promise<ChildParentSnapshot[]> {
  if (!tenantId) return []
  const ids = Array.from(new Set(Array.from(childIds ?? []).map((id) => String(id)).filter(Boolean)))
  if (!ids.length) return []
  const filter: FilterQuery<Organization> = {
    tenant: tenantId,
    deletedAt: null,
    id: { $in: ids },
  } as unknown as FilterQuery<Organization>
  const children = await em.find(Organization, filter)
  if (!children.length) return []
  const map = new Map(children.map((child) => [String(child.id), child.parentId ? String(child.parentId) : null]))
  return ids
    .filter((id) => map.has(id))
    .map((id) => ({
      childId: id,
      parentId: map.get(id) ?? null,
    }))
}

async function restoreChildParents(em: EntityManager, tenantId: string, snapshots: ChildParentSnapshot[]) {
  if (!snapshots?.length) return
  const ids = Array.from(new Set(snapshots.map((entry) => entry.childId).filter(Boolean)))
  if (!ids.length) return
  const filter: FilterQuery<Organization> = {
    tenant: tenantId,
    deletedAt: null,
    id: { $in: ids },
  } as unknown as FilterQuery<Organization>
  const children = await em.find(Organization, filter)
  if (!children.length) return
  const desired = new Map(snapshots.map((entry) => [entry.childId, entry.parentId ?? null]))
  const toPersist: Organization[] = []
  for (const child of children) {
    const id = String(child.id)
    if (!desired.has(id)) continue
    const nextParent = desired.get(id) ?? null
    if (child.parentId !== nextParent) {
      child.parentId = nextParent
      toPersist.push(child)
    }
  }
  if (toPersist.length) await em.persist(toPersist).flush()
}

const REPLAY_CYCLE_ERROR_KEY = 'directory.organizations.errors.replayCycle'

async function assertReplayKeepsHierarchyAcyclic(
  em: EntityManager,
  tenantId: string,
  organizationIds: Iterable<string>,
): Promise<void> {
  const filter: FilterQuery<Organization> = {
    tenant: tenantId,
    deletedAt: null,
  } as unknown as FilterQuery<Organization>
  const organizations = await findWithDecryption(em, Organization, filter, undefined, {
    tenantId,
    organizationId: null,
  })
  if (!findOrganizationParentCycle(organizations, organizationIds)) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      REPLAY_CYCLE_ERROR_KEY,
      "The organization hierarchy changed since this action, so it can't be reverted without making an organization its own ancestor.",
    ),
    code: REPLAY_CYCLE_ERROR_KEY,
  })
}

function normalizeChildIds(ids: readonly string[], exclude: string[]): string[] {
  const excludeSet = new Set(exclude)
  return Array.from(new Set(ids)).filter((id) => !excludeSet.has(id))
}

async function ensureParentExists(em: EntityManager, tenantId: string, parentId: string | null): Promise<void> {
  if (!parentId) return
  const parentFilter: FilterQuery<Organization> = { id: parentId, tenant: tenantId, deletedAt: null }
  const parent = await em.findOne(Organization, parentFilter)
  if (!parent) throw new CrudHttpError(400, { error: 'Parent not found' })
}

async function ensureChildrenValid(em: EntityManager, tenantId: string, childIds: string[]): Promise<void> {
  if (!childIds.length) return
  const childFilter: FilterQuery<Organization> = { id: { $in: childIds }, tenant: tenantId, deletedAt: null }
  const children = await em.find(Organization, childFilter)
  if (children.length !== childIds.length) throw new CrudHttpError(400, { error: 'Invalid child assignment' })
}

async function assignChildren(
  em: EntityManager,
  tenantId: string,
  recordId: string,
  desiredChildIds: Iterable<string>
): Promise<void> {
  const targetIds = Array.from(new Set(desiredChildIds)).filter((id) => id !== recordId)
  if (!targetIds.length) return
  const filter: FilterQuery<Organization> = { tenant: tenantId, deletedAt: null, id: { $in: targetIds } }
  const children = await em.find(Organization, filter)
  const toPersist: Organization[] = []
  for (const child of children) {
    if (String(child.id) === recordId) continue
    if (child.parentId !== recordId) {
      child.parentId = recordId
      toPersist.push(child)
    }
  }
  if (toPersist.length) await em.persist(toPersist).flush()
}

async function clearRemovedChildren(em: EntityManager, tenantId: string, recordId: string, desiredChildIds: Set<string>): Promise<void> {
  const currentFilter: FilterQuery<Organization> = { tenant: tenantId, parentId: recordId, deletedAt: null }
  const current = await em.find(Organization, currentFilter)
  const toPersist = current.filter((child) => !desiredChildIds.has(String(child.id)))
  if (!toPersist.length) return
  for (const child of toPersist) child.parentId = null
  await em.persist(toPersist).flush()
}

async function surfaceOrganizationSlugConflict(error: unknown): Promise<never> {
  if (!isOrganizationSlugConflict(error)) throw error
  const { translate } = await resolveTranslations()
  throw conflict(translate('directory.organizations.errors.slugUnavailable', 'This organization slug is already in use.'))
}

const createOrganizationCommand: CommandHandler<Record<string, unknown>, Organization> = {
  id: 'directory.organizations.create',
  replayAuthorization: {
    features: [MANAGE_ORGANIZATIONS_FEATURE],
    resolveScope: (params) => resolveOrganizationReplayScope('create', params),
  },
  authorizeReplay: (params) => authorizeOrganizationReplay('create', params),
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(organizationCreateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const tenantId = await enforceTenantSelection(ctx, parsed.tenantId)
    if (!tenantId) throw new CrudHttpError(400, { error: 'Tenant scope required' })

    const scope = await resolveOrganizationActorScope(ctx)
    const parentId = parsed.parentId ?? null
    const childIds = normalizeChildIds(parsed.childIds ?? [], parentId ? [parentId] : [])
    if (parentId && childIds.includes(parentId)) throw new CrudHttpError(400, { error: 'Child cannot equal parent' })
    assertOrganizationCreateRootAccess(scope, parentId)

    const tenantRef = em.getReference(Tenant, tenantId)
    const baseSlug = parsed.slug ? parsed.slug : slugify(parsed.name)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    let organization!: Organization
    await withAtomicFlush(em, [
      async () => {
        await lockOrganizationHierarchyForTenant(em, tenantId)
        const scope = await resolveLockedOrganizationActorScope(em, ctx, tenantId)
        assertOrganizationCreateRootAccess(scope, parentId)
        assertOrganizationIdsInScope(scope, [parentId, ...childIds])
        await assertHierarchyAssignmentsInScope(em, scope, tenantId,
          childIds.map((childId) => ({ childId, parentId: null })))
        if (parentId) {
          await ensureParentExists(em, tenantId, parentId)
        }
        await ensureChildrenValid(em, tenantId, childIds)
        const childParentsBefore = await loadChildParentSnapshots(em, tenantId, childIds)
        const slug = baseSlug ? await allocateOrganizationSlug(em, tenantId, baseSlug) : null
        organization = await de.createOrmEntity({
          entity: Organization,
          data: {
            tenant: tenantRef,
            name: parsed.name,
            slug,
            logoUrl: parsed.logoUrl ?? null,
            logoPreserveAspectRatio: parsed.logoPreserveAspectRatio ?? false,
            isActive: parsed.isActive ?? true,
            parentId,
          },
        })
        setInternalTenantId(organization, tenantId)
        const recordId = String(organization.id)

        if (childIds.length) {
          await assignChildren(em, tenantId, recordId, childIds)
        }
        const childParentsAfter = await loadChildParentSnapshots(em, tenantId, childIds)
        setUndoMeta(organization, { childParentsBefore, childParentsAfter })

        await setCustomFieldsIfAny({
          dataEngine: de,
          entityId: E.directory.organization,
          recordId,
          tenantId,
          organizationId: recordId,
          values: custom,
        })

        await rebuildHierarchyForTenant(em, tenantId)
      },
    ], { transaction: true }).catch(surfaceOrganizationSlugConflict)

    const recordId = String(organization.id)
    const identifiers = { id: recordId, organizationId: recordId, tenantId }
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: organization,
      identifiers,
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })

    return organization
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantId = resolveTenantIdFromEntity(result)
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: E.directory.organization,
      recordId: String(result.id),
      tenantId,
      organizationId: String(result.id),
    })
    return serializeOrganization(result, custom)
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const meta = getUndoMeta(result)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantId = resolveTenantIdFromEntity(result)
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: E.directory.organization,
      recordId: String(result.id),
      tenantId,
      organizationId: String(result.id),
    })
    const afterSnapshots = captureOrganizationSnapshots(result, meta.childParentsAfter ?? [], custom)
    return {
      actionLabel: translate('directory.audit.organizations.create', 'Create organization'),
      resourceKind: 'directory.organization',
      resourceId: String(result.id),
      tenantId,
      snapshotAfter: afterSnapshots.view,
      payload: {
        undo: {
          after: afterSnapshots.undo,
          childrenBefore: meta.childParentsBefore ?? [],
        },
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrganizationUndoPayload>(logEntry)
    const after = payload?.after
    const childrenBefore = payload?.childrenBefore ?? []
    if (!after) return
    const tenantId = after.tenantId
    if (!tenantId) return
    await assertOrganizationUndoTenantAccess(ctx, tenantId)
    const em = (ctx.container.resolve('em') as EntityManager)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    let organization: Organization | null = null
    await withAtomicFlush(em, [
      async () => {
        await lockOrganizationHierarchyForTenant(em, tenantId)
        await assertOrganizationReplayAccess(em, ctx, after, tenantId, null, childrenBefore, true)
        await restoreChildParents(em, tenantId, childrenBefore)
        if (after.custom && Object.keys(after.custom).length) {
          const reset = buildCustomFieldResetMap(undefined, after.custom)
          if (Object.keys(reset).length) {
            const resetValues = reset as Parameters<DataEngine['setCustomFields']>[0]['values']
            await de.setCustomFields({
              entityId: E.directory.organization,
              recordId: after.id,
              tenantId,
              organizationId: after.id,
              values: resetValues,
              notify: false,
            })
          }
        }
        organization = await de.deleteOrmEntity({
          entity: Organization,
          where: buildOrganizationMutationFilter(after.id, tenantId),
          soft: true,
          softDeleteField: 'deletedAt',
        })
        if (organization) {
          organization.isActive = false
          organization.parentId = null
          await em.flush()
        }
        await assertReplayKeepsHierarchyAcyclic(
          em,
          tenantId,
          childrenBefore.map((entry) => entry.childId).filter((childId) => childId !== after.id),
        )
        await rebuildHierarchyForTenant(em, tenantId)
      },
    ], { transaction: true })
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: organization,
      identifiers: { id: after.id, tenantId, organizationId: after.id },
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<OrganizationUndoSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for organization create' })
    const tenantId = after.tenantId
    if (!tenantId) throw new CrudHttpError(400, { error: '[internal] redo snapshot missing tenant for organization create' })
    await assertOrganizationUndoTenantAccess(ctx, tenantId)
    const em = (ctx.container.resolve('em') as EntityManager)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    let organization!: Organization
    await withAtomicFlush(em, [
      async () => {
        await lockOrganizationHierarchyForTenant(em, tenantId)
        await assertOrganizationReplayAccess(em, ctx, after, tenantId, after.parentId,
          after.childParents.map((entry) => ({ ...entry, parentId: after.id })))
        const existing = await em.findOne(Organization, buildOrganizationUndoTargetFilter(after.id, tenantId))
        if (existing) {
          existing.deletedAt = null
          existing.name = after.name
          if (after.slug !== undefined) existing.slug = after.slug ?? null
          if (after.logoUrl !== undefined) existing.logoUrl = after.logoUrl ?? null
          if (after.logoPreserveAspectRatio !== undefined) existing.logoPreserveAspectRatio = !!after.logoPreserveAspectRatio
          existing.isActive = after.isActive
          existing.parentId = after.parentId
          await em.flush()
          organization = existing
        } else {
          const snapshotAfter = logEntry.snapshotAfter
          const createdAt = after.createdAt ?? (
            snapshotAfter && typeof snapshotAfter === 'object' && 'createdAt' in snapshotAfter
              ? snapshotAfter.createdAt
              : undefined
          )
          const creationTime = typeof createdAt === 'string' || createdAt instanceof Date
            ? reviveSnapshotDates({ createdAt }, ['createdAt'])
            : {}
          organization = await de.createOrmEntity({
            entity: Organization,
            data: {
              id: after.id,
              ...creationTime,
              name: after.name,
              slug: after.slug ?? null,
              logoUrl: after.logoUrl ?? null,
              logoPreserveAspectRatio: after.logoPreserveAspectRatio ?? false,
              tenant: em.getReference(Tenant, tenantId),
              isActive: after.isActive,
              parentId: after.parentId,
            },
          })
        }
        setInternalTenantId(organization, tenantId)

        if (after.custom && Object.keys(after.custom).length) {
          const reset = buildCustomFieldResetMap(after.custom, undefined)
          if (Object.keys(reset).length) {
            const resetValues = reset as Parameters<DataEngine['setCustomFields']>[0]['values']
            await de.setCustomFields({
              entityId: E.directory.organization,
              recordId: after.id,
              tenantId,
              organizationId: after.id,
              values: resetValues,
              notify: false,
            })
          }
        }

        await assignChildren(em, tenantId, after.id, after.childParents.map((entry) => entry.childId))
        await assertReplayKeepsHierarchyAcyclic(em, tenantId, [
          after.id,
          ...after.childParents.map((entry) => entry.childId),
        ])
        await rebuildHierarchyForTenant(em, tenantId)
      },
    ], { transaction: true }).catch(surfaceOrganizationSlugConflict)

    const identifiers = { id: after.id, organizationId: after.id, tenantId }
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: organization,
      identifiers,
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })

    return organization
  },
}

const updateOrganizationCommand: CommandHandler<Record<string, unknown>, Organization> = {
  id: 'directory.organizations.update',
  replayAuthorization: {
    features: [MANAGE_ORGANIZATIONS_FEATURE],
    resolveScope: (params) => resolveOrganizationReplayScope('update', params),
  },
  authorizeReplay: (params) => authorizeOrganizationReplay('update', params),
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(organizationUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const { organization: current, tenantId, scope } = await loadAuthorizedOrganizationTarget(em, parsed.id, ctx)
    const currentChildIds = Array.isArray(current.childIds) ? current.childIds : []
    const requestedChildIds = Array.isArray(parsed.childIds) ? parsed.childIds : []
    assertOrganizationIdsInScope(scope, requestedChildIds)
    if (parsed.parentId !== undefined) {
      assertOrganizationIdsInScope(scope, [parsed.parentId])
      if ((parsed.parentId ?? null) !== (current.parentId ?? null)) {
        assertOrganizationIdsInScope(scope, [current.parentId])
      }
    }
    const combinedChildIds = new Set<string>([...currentChildIds.map(String), ...requestedChildIds.map(String)])
    const childParentsBefore = tenantId && parsed.childIds !== undefined
      ? await loadChildParentSnapshots(em, tenantId, combinedChildIds)
      : []
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: E.directory.organization,
      recordId: String(current.id),
      tenantId,
      organizationId: String(current.id),
    })
    return { before: captureOrganizationSnapshots(current, childParentsBefore, custom) }
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(organizationUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const { tenantId } = await loadAuthorizedOrganizationTarget(em, parsed.id, ctx)

    const parentProvided = parsed.parentId !== undefined
    const childrenProvided = parsed.childIds !== undefined
    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    let resolvedOrganization!: Organization
    await withAtomicFlush(em, [
      async () => {
        await lockOrganizationHierarchyForTenant(em, tenantId)
        const scope = await resolveLockedOrganizationActorScope(em, ctx, tenantId)
        assertOrganizationIdsInScope(scope, [parsed.id])
        const existing = await em.findOne(
          Organization,
          buildOrganizationMutationFilter(parsed.id, tenantId),
          { refresh: true },
        )
        if (!existing) throw new CrudHttpError(404, { error: 'Not found' })

        const parentId = parentProvided ? parsed.parentId ?? null : existing.parentId ?? null
        if (parentProvided) {
          assertOrganizationIdsInScope(scope, [parentId])
          if (parentId !== existing.parentId) assertOrganizationIdsInScope(scope, [existing.parentId])
        }
        if (parentProvided && parentId) {
          if (parentId === parsed.id) throw new CrudHttpError(400, { error: 'Organization cannot be its own parent' })
          if (Array.isArray(existing.descendantIds) && existing.descendantIds.includes(parentId)) {
            throw new CrudHttpError(400, { error: 'Cannot assign descendant as parent' })
          }
          await ensureParentExists(em, tenantId, parentId)
        }

        const normalizedChildIds = normalizeChildIds(parsed.childIds ?? [], [parsed.id, parentProvided ? parentId ?? '' : ''])
        if (normalizedChildIds.some((id) => id === parentId)) throw new CrudHttpError(400, { error: 'Child cannot equal parent' })
        if (Array.isArray(existing.ancestorIds) && normalizedChildIds.some((id) => existing.ancestorIds.includes(id))) {
          throw new CrudHttpError(400, { error: 'Cannot assign ancestor as child' })
        }

        assertOrganizationIdsInScope(scope, normalizedChildIds)
        if (normalizedChildIds.length) {
          await ensureChildrenValid(em, tenantId, normalizedChildIds)
          const childFilter = {
            tenant: tenantId,
            deletedAt: null,
            id: { $in: normalizedChildIds },
          } as unknown as FilterQuery<Organization>
          const children = await em.find(Organization, childFilter)
          for (const child of children) {
            if (Array.isArray(child.descendantIds) && child.descendantIds.includes(parsed.id)) {
              throw new CrudHttpError(400, { error: 'Cannot assign descendant cycle' })
            }
          }
        }

        if (childrenProvided) {
          const currentChildren = await findWithDecryption(em, Organization,
            { tenant: tenantId, parentId: parsed.id, deletedAt: null }, undefined, { tenantId, organizationId: parsed.id })
          const desiredChildren = new Set(normalizedChildIds)
          await assertHierarchyAssignmentsInScope(em, scope, tenantId, [
            ...normalizedChildIds.map((childId) => ({ childId, parentId: parsed.id })),
            ...currentChildren.filter((child) => !desiredChildren.has(String(child.id)))
              .map((child) => ({ childId: String(child.id), parentId: null })),
          ])
        }

        const combinedChildIds = new Set<string>([
          ...normalizedChildIds.map(String),
          ...(Array.isArray(existing.childIds) ? existing.childIds.map(String) : []),
        ])
        const childParentsBefore = childrenProvided ? await loadChildParentSnapshots(em, tenantId, combinedChildIds) : []
        const customScope = { entityId: E.directory.organization, recordId: parsed.id, tenantId, organizationId: parsed.id }
        const editsCustomFields = Object.keys(custom).length > 0
        const updateBefore = captureOrganizationSnapshots(existing, childParentsBefore,
          editsCustomFields ? await loadCustomFieldSnapshot(em, customScope) : undefined)

        let resolvedSlug: string | null | undefined
        if (parsed.slug !== undefined) {
          resolvedSlug = parsed.slug ? await allocateOrganizationSlug(em, tenantId, parsed.slug, { excludeId: parsed.id }) : parsed.slug
        }

        const organization = await de.updateOrmEntity({
          entity: Organization,
          where: buildOrganizationMutationFilter(parsed.id, tenantId),
          apply: (entity) => {
            if (parsed.name !== undefined) entity.name = parsed.name
            if (resolvedSlug !== undefined) entity.slug = resolvedSlug
            if (parsed.logoUrl !== undefined) entity.logoUrl = parsed.logoUrl ?? null
            if (parsed.logoPreserveAspectRatio !== undefined) entity.logoPreserveAspectRatio = parsed.logoPreserveAspectRatio
            if (parsed.isActive !== undefined) entity.isActive = parsed.isActive
            if (parentProvided) entity.parentId = parentId
          },
        })
        if (!organization) throw new CrudHttpError(404, { error: 'Not found' })
        setInternalTenantId(organization, tenantId)

        const recordId = String(organization.id)
        const desiredChildIds = new Set(normalizedChildIds.filter((id) => id !== recordId))
        if (childrenProvided) {
          await clearRemovedChildren(em, tenantId, recordId, desiredChildIds)
          await assignChildren(em, tenantId, recordId, desiredChildIds)
        }
        const childParentsAfter = childrenProvided ? await loadChildParentSnapshots(em, tenantId, combinedChildIds) : []

        await setCustomFieldsIfAny({
          dataEngine: de,
          entityId: E.directory.organization,
          recordId,
          tenantId,
          organizationId: recordId,
          values: custom,
        })
        const updateAfter = captureOrganizationSnapshots(organization, childParentsAfter,
          editsCustomFields ? await loadCustomFieldSnapshot(em, customScope) : undefined)
        setUndoMeta(organization, { updateBefore, updateAfter })

        await rebuildHierarchyForTenant(em, tenantId)
        resolvedOrganization = organization
      },
    ], { transaction: true }).catch(surfaceOrganizationSlugConflict)

    const recordId = String(resolvedOrganization.id)
    const identifiers = { id: recordId, organizationId: recordId, tenantId }
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: resolvedOrganization,
      identifiers,
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })

    return resolvedOrganization
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantId = resolveTenantIdFromEntity(result)
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: E.directory.organization,
      recordId: String(result.id),
      tenantId,
      organizationId: String(result.id),
    })
    return serializeOrganization(result, custom)
  },
  buildLog: async ({ snapshots, result }) => {
    const { translate } = await resolveTranslations()
    const meta = getUndoMeta(result)
    const beforeSnapshots = meta.updateBefore ?? snapshots.before as OrganizationSnapshots | undefined
    const beforeRecord = beforeSnapshots?.view ?? null
    const afterSnapshots = meta.updateAfter ?? captureOrganizationSnapshots(result, [], (snapshots.after as SerializedOrganization | undefined)?.custom)
    const after = afterSnapshots.view
    const custom = after.custom
    const changes = buildChanges(beforeRecord, after as Record<string, unknown>, ['name', 'slug', 'logoUrl', 'logoPreserveAspectRatio', 'isActive', 'parentId'])
    const customDiff = diffCustomFieldChanges(beforeRecord?.custom, custom)
    for (const [key, diff] of Object.entries(customDiff)) {
      changes[`cf_${key}`] = diff
    }
    return {
      actionLabel: translate('directory.audit.organizations.update', 'Update organization'),
      resourceKind: 'directory.organization',
      resourceId: String(result.id),
      changes,
      tenantId: after.tenantId,
      payload: {
        undo: {
          before: beforeSnapshots?.undo ?? null,
          after: afterSnapshots.undo,
        },
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrganizationUndoPayload>(logEntry)
    const before = payload?.before
    const after = payload?.after
    if (!before) return
    const tenantId = before.tenantId
    if (!tenantId) return
    await assertOrganizationUndoTenantAccess(ctx, tenantId)
    const em = (ctx.container.resolve('em') as EntityManager)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    let updated: Organization | null = null
    await withAtomicFlush(em, [
      async () => {
        const locked = await lockOrganizationHierarchyForTenant(em, tenantId)
        const { expectedParents, childSnapshots, changedFields } = organizationUpdateUndoChanges(before, after)
        const currentRow = locked.find((organization) => organization.id === before.id)
        const targetParentId = changedFields.includes('parentId') ? before.parentId : (currentRow ? currentRow.parentId ?? null : before.parentId)
        await assertOrganizationReplayAccess(
          em, ctx, before, tenantId, targetParentId, childSnapshots, false, undefined, false,
        )
        const { translate } = await resolveTranslations()
        const stale = () => conflict(translate('directory.organizations.errors.replayStale'))
        const reset = buildCustomFieldResetMap(before.custom, after?.custom)
        if (after && Object.keys(reset).length) {
          const changed = diffCustomFieldChanges(before.custom, after.custom)
          for (const key of Object.keys(reset)) {
            if (!Object.hasOwn(changed, key)) delete reset[key]
          }
          if (Object.keys(reset).length) {
            const current = await loadCustomFieldSnapshot(em, {
              entityId: E.directory.organization, recordId: before.id, tenantId, organizationId: before.id,
            })
            const later = diffCustomFieldChanges(after.custom, current)
            if (Object.keys(reset).some((key) => Object.hasOwn(later, key))) throw stale()
          }
        }
        updated = await de.updateOrmEntity({
          entity: Organization,
          where: buildOrganizationMutationFilter(before.id, tenantId),
          apply: (entity) => {
            if (entity.deletedAt) throw notFound()
            if (expectedParents && childSnapshots.length) {
              const current = new Map(locked.map((child) => [child.id, child.parentId]))
              if (childSnapshots.some(({ childId }) => current.get(childId) !== expectedParents.get(childId))) throw stale()
            }
            if (after && changedFields.some((field) => after[field] !== undefined && (entity[field] ?? null) !== after[field])) {
              throw stale()
            }
            Object.assign(entity, Object.fromEntries(changedFields.map((field) => [field, before[field]])))
          },
        })
        if (!updated) throw notFound()
        setInternalTenantId(updated, tenantId)
        if (Object.keys(reset).length) {
          const resetValues = reset as Parameters<DataEngine['setCustomFields']>[0]['values']
          await de.setCustomFields({
            entityId: E.directory.organization,
            recordId: before.id,
            tenantId,
            organizationId: before.id,
            values: resetValues,
            notify: false,
          })
        }
        await restoreChildParents(em, tenantId, childSnapshots)
        await assertReplayKeepsHierarchyAcyclic(em, tenantId, [
          before.id,
          ...(childSnapshots ?? []).map((entry) => entry.childId),
        ])
        await rebuildHierarchyForTenant(em, tenantId)
      },
    ], { transaction: true }).catch(surfaceOrganizationSlugConflict)
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: updated,
      identifiers: {
        id: before.id,
        tenantId,
        organizationId: before.id,
      },
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })
  },
}

const deleteOrganizationCommand: CommandHandler<{ body: any; query: Record<string, string> }, Organization> = {
  id: 'directory.organizations.delete',
  replayAuthorization: {
    features: [MANAGE_ORGANIZATIONS_FEATURE],
    resolveScope: (params) => resolveOrganizationReplayScope('delete', params),
  },
  authorizeReplay: (params) => authorizeOrganizationReplay('delete', params),
  async prepare(input, ctx) {
    const id = requireId(input, 'Organization id required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const { organization: existing, tenantId, scope } = await loadAuthorizedOrganizationTarget(em, id, ctx)
    assertOrganizationIdsInScope(scope, [existing.parentId, ...(existing.childIds ?? [])])
    const childParentsBefore = tenantId
      ? await loadChildParentSnapshots(em, tenantId, Array.isArray(existing.childIds) ? existing.childIds : [])
      : []
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: E.directory.organization,
      recordId: String(existing.id),
      tenantId,
      organizationId: String(existing.id),
    })
    return { before: captureOrganizationSnapshots(existing, childParentsBefore, custom) }
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Organization id required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const { tenantId } = await loadAuthorizedOrganizationTarget(em, id, ctx)
    let parentId: string | null = null
    let childSnapshotsBefore: ChildParentSnapshot[] = []

    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    let resolvedDeleted!: Organization
    await withAtomicFlush(em, [
      async () => {
        await lockOrganizationHierarchyForTenant(em, tenantId)
        const scope = await resolveLockedOrganizationActorScope(em, ctx, tenantId)
        assertOrganizationIdsInScope(scope, [id])
        const existing = await findOneWithDecryption(em, Organization,
          buildOrganizationMutationFilter(id, tenantId), { refresh: true }, { tenantId, organizationId: id })
        if (!existing) throw notFound()
        parentId = existing.parentId ?? null
        assertOrganizationIdsInScope(scope, [parentId])
        const children = await findWithDecryption(em, Organization,
          { tenant: tenantId, parentId: id, deletedAt: null }, undefined, { tenantId, organizationId: id })
        childSnapshotsBefore = children.map((child) => ({ childId: String(child.id), parentId: id }))
        await assertHierarchyAssignmentsInScope(em, scope, tenantId,
          childSnapshotsBefore.map((entry) => ({ ...entry, parentId })))
        const deleted = await de.deleteOrmEntity({
          entity: Organization,
          where: buildOrganizationMutationFilter(id, tenantId),
          soft: true,
          softDeleteField: 'deletedAt',
        })
        if (!deleted) throw new CrudHttpError(404, { error: 'Not found' })
        setInternalTenantId(deleted, tenantId)
        deleted.isActive = false
        deleted.parentId = null
        resolvedDeleted = deleted
      },
      async () => {
        const deleted = resolvedDeleted
        const childrenFilter: FilterQuery<Organization> = { tenant: tenantId, parentId: id, deletedAt: null }
        const children = await em.find(Organization, childrenFilter)
        const toPersist: Organization[] = []
        for (const child of children) {
          child.parentId = parentId
          toPersist.push(child)
        }
        toPersist.push(deleted)
        if (toPersist.length) em.persist(toPersist)
        setUndoMeta(deleted, { childParentsBefore: childSnapshotsBefore })
      },
      async () => {
        await rebuildHierarchyForTenant(em, tenantId)
      },
    ], { transaction: true })

    const identifiers = { id, organizationId: id, tenantId }
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: resolvedDeleted,
      identifiers,
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })

    return resolvedDeleted
  },
  buildLog: async ({ snapshots, input }) => {
    const { translate } = await resolveTranslations()
    const beforeSnapshots = snapshots.before as OrganizationSnapshots | undefined
    const beforeSnapshot = beforeSnapshots?.view ?? null
    const beforeUndo = beforeSnapshots?.undo ?? null
    const id = String(input?.body?.id ?? input?.query?.id ?? '')
    const fallbackId = beforeSnapshot?.id ?? null
    const fallbackTenant = beforeSnapshot?.tenantId ?? null
    return {
      actionLabel: translate('directory.audit.organizations.delete', 'Delete organization'),
      resourceKind: 'directory.organization',
      resourceId: id || fallbackId || null,
      snapshotBefore: beforeSnapshot ?? null,
      tenantId: beforeUndo?.tenantId ?? fallbackTenant,
      payload: {
        undo: {
          before: beforeUndo,
        },
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrganizationUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const tenantId = before.tenantId
    if (!tenantId) return
    await assertOrganizationUndoTenantAccess(ctx, tenantId)
    const em = (ctx.container.resolve('em') as EntityManager)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    let organization: Organization | null = null
    await withAtomicFlush(em, [
      async () => {
        await lockOrganizationHierarchyForTenant(em, tenantId)
        await assertOrganizationReplayAccess(em, ctx, before, tenantId, before.parentId, before.childParents)
        organization = await em.findOne(
          Organization,
          buildOrganizationUndoTargetFilter(before.id, tenantId),
        )
        if (organization) {
          organization.deletedAt = null
          organization.isActive = before.isActive
          organization.name = before.name
          if (before.slug !== undefined) organization.slug = before.slug
          organization.parentId = before.parentId
          await em.flush()
          if (tenantId) setInternalTenantId(organization, tenantId)
        } else {
          organization = await de.createOrmEntity({
            entity: Organization,
            data: {
              id: before.id,
              name: before.name,
              slug: before.slug ?? null,
              tenant: tenantId ? em.getReference(Tenant, tenantId) : undefined,
              isActive: before.isActive,
              parentId: before.parentId,
            },
          })
          if (tenantId) setInternalTenantId(organization, tenantId)
        }
        if (tenantId) {
          const customValues = buildCustomFieldResetMap(before.custom, undefined)
          if (Object.keys(customValues).length) {
            const resetValues = customValues as Parameters<DataEngine['setCustomFields']>[0]['values']
            await de.setCustomFields({
              entityId: E.directory.organization,
              recordId: before.id,
              tenantId,
              organizationId: before.id,
              values: resetValues,
              notify: false,
            })
          }
        }
        await restoreChildParents(em, tenantId, before.childParents)
        await assertReplayKeepsHierarchyAcyclic(em, tenantId, [
          before.id,
          ...(before.childParents ?? []).map((entry) => entry.childId),
        ])
        await rebuildHierarchyForTenant(em, tenantId)
      },
    ], { transaction: true }).catch(surfaceOrganizationSlugConflict)
    await invalidateOrganizationTenantPermissionsCache(ctx, tenantId)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: organization,
      identifiers: {
        id: before.id,
        tenantId,
        organizationId: before.id,
      },
      events: organizationCrudEvents,
      indexer: organizationCrudIndexer,
    })
  },
}

type OrganizationUndoPayload = {
  before?: OrganizationUndoSnapshot | null
  after?: OrganizationUndoSnapshot | null
  childrenBefore?: ChildParentSnapshot[] | null
}

type OrganizationUndoMeta = {
  updateBefore?: OrganizationSnapshots
  updateAfter?: OrganizationSnapshots
  childParentsBefore?: ChildParentSnapshot[]
  childParentsAfter?: ChildParentSnapshot[]
}

const UNDO_META_KEY: unique symbol = Symbol('directory.organization.undoMeta')

function getUndoMeta(entity: Organization): OrganizationUndoMeta {
  return (Reflect.get(entity, UNDO_META_KEY) as OrganizationUndoMeta | undefined) ?? {}
}

function setUndoMeta(entity: Organization, meta: Partial<OrganizationUndoMeta>) {
  const current = getUndoMeta(entity)
  Reflect.set(entity, UNDO_META_KEY, { ...current, ...meta })
}

registerCommand(createOrganizationCommand)
registerCommand(updateOrganizationCommand)
registerCommand(deleteOrganizationCommand)

function setInternalTenantId(entity: Organization, tenantId: string) {
  Reflect.set(entity, '__tenantId', tenantId)
}

function tenantIdFromContext(ctx: CrudEmitContext<Organization>): string | null {
  return resolveTenantIdFromEntity(ctx.entity) ?? ctx.identifiers.tenantId ?? null
}
