import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  commandRegistry,
  resolveEffectiveReplayScope,
  type CommandHandler,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayFeatureOrganizationAccess,
  type ReplayRbacService,
  type ResolvedReplayScope,
} from '@open-mercato/shared/lib/commands'
import {
  actionLogBelongsToAuth,
  resolveCanonicalAuthSubject,
} from '@open-mercato/shared/lib/commands/actor-subject'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  isDeletedOrganizationTargetInScope,
  isOrganizationTargetAuthorizedByFeatureAccess,
  resolveOrganizationScope,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'

export type ReplayAuthorizationInput = {
  auth: NonNullable<AuthContext>
  organizationId: string | null
  /** Explicit organization selection from request scope (`null` means "All organizations"). */
  selectedOrganizationId?: string | null
  /** Explicit override for whether "All organizations" selection is active (matches route preflight). */
  allOrganizationsSelected?: boolean
  selfFeature: string
  tenantFeature: string
  unavailableMessage: string
  targetTenantId?: string | null
  targetOrganizationId?: string | null
  isTenantWide?: boolean
  personalNullOrgSelfReplay?: boolean
  includeDeletedOrganization?: boolean
  recordedParentOrganizationId?: string | null
}

export type AuditReplayScopeCheckInput = {
  em?: Pick<EntityManager, 'findOne'> | null
  rbac: ReplayRbacService
  auth: NonNullable<AuthContext>
  log: Pick<CommandUndoLogEntry, 'actorUserId' | 'contextJson' | 'tenantId' | 'organizationId'>
  scope: Pick<OrganizationScope, 'filterIds' | 'allowedIds'>
  organizationId: string | null
  allOrganizationsSelected?: boolean
  canReplayTenant: boolean
  selfFeature: string
  tenantFeature: string
  targetTenantId?: string | null
  targetOrganizationId?: string | null
  isTenantWide?: boolean
  personalNullOrgSelfReplay?: boolean
  includeDeletedOrganization?: boolean
  recordedParentOrganizationId?: string | null
  useEntityManager?: boolean
}

function normalizeScopeString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export async function resolveAuditReplayTargetScope(args: {
  commandId: string | null | undefined
  operation: CommandReplayOperation
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
  handler?: CommandHandler<unknown, unknown> | null
}): Promise<{
  handler: CommandHandler<unknown, unknown> | null
  resolvedScope: ResolvedReplayScope
}> {
  const handler = args.handler !== undefined
    ? args.handler
    : (typeof args.commandId === 'string' && args.commandId.trim().length > 0
        ? await commandRegistry.load(args.commandId)
        : null)
  const resolvedScope = await resolveEffectiveReplayScope({
    policy: handler?.replayAuthorization,
    operation: args.operation,
    ctx: args.ctx,
    logEntry: args.logEntry,
    em: args.em,
  })
  return { handler, resolvedScope }
}

export function isAuditReplayOrganizationAllowed(input: {
  scope: Pick<OrganizationScope, 'filterIds' | 'allowedIds'>
  organizationId: string | null
  targetOrganizationId: string | null | undefined
  canReplayTenant: boolean
  isTenantWide?: boolean
  personalNullOrgSelfReplay?: boolean
  allOrganizationsSelected?: boolean
}): boolean {
  if (isExplicitlyEmptyOrganizationScope(input.scope)) return false
  if (input.personalNullOrgSelfReplay && !input.targetOrganizationId && !input.isTenantWide) return true
  if (input.isTenantWide || !input.targetOrganizationId) {
    return input.scope.allowedIds === null
  }
  const organizationIds = input.scope.filterIds ?? input.scope.allowedIds
  if (Array.isArray(organizationIds)) {
    return isOrganizationAccessAllowed({
      isSuperAdmin: false,
      allowedOrganizationIds: organizationIds,
      targetOrganizationId: input.targetOrganizationId,
    }) && isOrganizationAccessAllowed({
      isSuperAdmin: false,
      allowedOrganizationIds: input.scope.allowedIds ?? null,
      targetOrganizationId: input.targetOrganizationId,
    })
  }
  return input.targetOrganizationId === input.organizationId
    || ((input.canReplayTenant || input.allOrganizationsSelected === true) && input.organizationId === null)
}

async function isLiveGlobalSuperAdmin(args: {
  rbac: ReplayRbacService
  em?: unknown
  useEntityManager: boolean
  userId: string
}): Promise<boolean> {
  const { rbac, em, useEntityManager, userId } = args
  const aclScope = { tenantId: null, organizationId: null, tenantWide: true }
  const acl = useEntityManager && typeof rbac.loadAclWithEntityManager === 'function'
    ? (em ? await rbac.loadAclWithEntityManager(em, userId, aclScope) : null)
    : typeof rbac.loadAcl === 'function'
      ? await rbac.loadAcl(userId, aclScope)
      : (typeof rbac.loadAclWithEntityManager === 'function' && em
          ? await rbac.loadAclWithEntityManager(em, userId, aclScope)
          : null)
  return acl?.isSuperAdmin === true
}

async function resolveSingleAuditFeatureAccess(args: {
  rbac: ReplayRbacService
  em?: unknown
  useEntityManager: boolean
  userId: string
  feature: string
  tenantId: string
}): Promise<ReplayFeatureOrganizationAccess | null> {
  const { rbac, em, useEntityManager, userId, feature, tenantId } = args
  if (useEntityManager && typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function') {
    if (!em) return null
    return rbac.resolveFeatureOrganizationAccessWithEntityManager(em, userId, [feature], { tenantId })
  }
  if (!useEntityManager && typeof rbac.resolveFeatureOrganizationAccess === 'function') {
    return rbac.resolveFeatureOrganizationAccess(userId, [feature], { tenantId })
  }
  if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
    return rbac.resolveFeatureOrganizationAccess(userId, [feature], { tenantId })
  }
  if (typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function' && em) {
    return rbac.resolveFeatureOrganizationAccessWithEntityManager(em, userId, [feature], { tenantId })
  }

  // Fallback only for minimal test doubles omitting resolveFeatureOrganizationAccess*:
  // uses the tenantWide: true ACL projection.
  const aclScope = { tenantId, organizationId: null, tenantWide: true }
  const acl = useEntityManager && typeof rbac.loadAclWithEntityManager === 'function'
    ? (em ? await rbac.loadAclWithEntityManager(em, userId, aclScope) : null)
    : typeof rbac.loadAcl === 'function'
      ? await rbac.loadAcl(userId, aclScope)
      : (typeof rbac.loadAclWithEntityManager === 'function' && em
          ? await rbac.loadAclWithEntityManager(em, userId, aclScope)
          : null)
  if (!acl) return null
  const hasFeature = authorizeFeatures([feature], {
    grantedFeatures: acl.isSuperAdmin ? ['*'] : acl.features,
    unrestricted: acl.isSuperAdmin,
  })
  const unrestricted = hasFeature && (acl.isSuperAdmin || acl.organizations === null)
  return {
    unrestricted,
    filterOrganizationIds: unrestricted
      ? (organizations) => organizations.map((organization) => organization.id)
      : () => [],
  }
}

async function resolveCombinedAuditFeatureAccess(args: {
  rbac: ReplayRbacService
  em?: unknown
  useEntityManager: boolean
  userId: string
  selfFeature: string
  tenantFeature: string
  requiresTenantFeature: boolean
  tenantId: string
}): Promise<ReplayFeatureOrganizationAccess | null> {
  const selfAccess = await resolveSingleAuditFeatureAccess({
    rbac: args.rbac,
    em: args.em,
    useEntityManager: args.useEntityManager,
    userId: args.userId,
    feature: args.selfFeature,
    tenantId: args.tenantId,
  })
  if (!selfAccess) return null
  if (!args.requiresTenantFeature) return selfAccess

  const tenantAccess = await resolveSingleAuditFeatureAccess({
    rbac: args.rbac,
    em: args.em,
    useEntityManager: args.useEntityManager,
    userId: args.userId,
    feature: args.tenantFeature,
    tenantId: args.tenantId,
  })
  if (!tenantAccess) return null

  const unrestricted = selfAccess.unrestricted === true && tenantAccess.unrestricted === true
  return {
    unrestricted,
    filterOrganizationIds: (organizations) => {
      if (unrestricted) return organizations.map((organization) => organization.id)
      const selfAllowed = new Set(selfAccess.filterOrganizationIds(organizations))
      return tenantAccess.filterOrganizationIds(organizations).filter((id) => selfAllowed.has(id))
    },
  }
}

/**
 * Unified audit-layer replay scope check shared across route preflight (`undo`/`redo`)
 * and transaction-bound `authorizeAuditReplayWithEntityManager`.
 */
export async function isAuditReplayScopeAuthorized(
  input: AuditReplayScopeCheckInput,
): Promise<boolean> {
  if (isExplicitlyEmptyOrganizationScope(input.scope)) return false

  const actorTenantId = normalizeScopeString(input.auth.tenantId)
  const effectiveTargetTenantId = input.targetTenantId !== undefined
    ? normalizeScopeString(input.targetTenantId)
    : (input.log.tenantId !== undefined
        ? normalizeScopeString(input.log.tenantId)
        : actorTenantId)
  if (effectiveTargetTenantId !== null && effectiveTargetTenantId !== actorTenantId) {
    return false
  }

  const tenantId = effectiveTargetTenantId
  const useEntityManager = input.useEntityManager === true
  if (!tenantId) {
    return isLiveGlobalSuperAdmin({
      rbac: input.rbac,
      em: input.em,
      useEntityManager,
      userId: input.auth.sub,
    })
  }

  const effectiveTargetOrganizationId = input.targetOrganizationId !== undefined
    ? normalizeScopeString(input.targetOrganizationId)
    : normalizeScopeString(input.log.organizationId)
  const requiresTenantFeature = Boolean(
    input.log.actorUserId && !actionLogBelongsToAuth(input.log, input.auth),
  )
  const effectivePersonalNullOrgSelfReplay = Boolean(
    input.personalNullOrgSelfReplay === true
    && !effectiveTargetOrganizationId
    && input.isTenantWide !== true
    && actionLogBelongsToAuth(input.log, input.auth),
  )
  const effectiveIsTenantWide = !effectivePersonalNullOrgSelfReplay && Boolean(
    input.isTenantWide === true || !effectiveTargetOrganizationId,
  )

  if (input.includeDeletedOrganization === true) {
    const access = await resolveCombinedAuditFeatureAccess({
      rbac: input.rbac,
      em: input.em,
      useEntityManager,
      userId: input.auth.sub,
      selfFeature: input.selfFeature,
      tenantFeature: input.tenantFeature,
      requiresTenantFeature,
      tenantId,
    })
    if (!access) return false
    if (access.unrestricted === true) return true

    if (effectiveIsTenantWide || !effectiveTargetOrganizationId) {
      return false
    }

    // Organization-hierarchy commands (`directory.organizations.*`) log with
    // `organizationId: null` and authorize against the actor's allowed organization
    // scope (`scope.allowedIds`), not the single home/selected `filterIds`.
    // When `scope.allowedIds === null`, base org membership is unrestricted across
    // the tenant while `access` still restricts to the audit feature's org allowlist.
    const hierarchyScope: Pick<OrganizationScope, 'filterIds' | 'allowedIds'> = {
      allowedIds: input.scope.allowedIds,
      filterIds: input.scope.allowedIds,
    }
    const isInHierarchyBaseScope = (targetOrgId: string): boolean => (
      input.scope.allowedIds === null
        ? true
        : isAuditReplayOrganizationAllowed({
            scope: hierarchyScope,
            organizationId: input.organizationId,
            targetOrganizationId: targetOrgId,
            canReplayTenant: input.canReplayTenant,
            isTenantWide: false,
            personalNullOrgSelfReplay: false,
          })
    )

    if (isInHierarchyBaseScope(effectiveTargetOrganizationId)) {
      const directAllowed = await isOrganizationTargetAuthorizedByFeatureAccess(input.em, {
        tenantId,
        targetOrganizationId: effectiveTargetOrganizationId,
        access,
      })
      if (directAllowed) return true
      if (input.scope.allowedIds !== null) return false
    }

    if (!input.em) return false
    return isDeletedOrganizationTargetInScope(input.em, {
      tenantId,
      targetOrganizationId: effectiveTargetOrganizationId,
      recordedParentOrganizationId: input.recordedParentOrganizationId ?? null,
      access,
      isParentAllowed: isInHierarchyBaseScope,
    })
  }

  if (!isAuditReplayOrganizationAllowed({
    scope: input.scope,
    organizationId: input.organizationId,
    targetOrganizationId: effectiveTargetOrganizationId,
    canReplayTenant: input.canReplayTenant,
    isTenantWide: effectiveIsTenantWide,
    personalNullOrgSelfReplay: effectivePersonalNullOrgSelfReplay,
    allOrganizationsSelected: input.allOrganizationsSelected,
  })) {
    return false
  }

  if (effectiveIsTenantWide) {
    const access = await resolveCombinedAuditFeatureAccess({
      rbac: input.rbac,
      em: input.em,
      useEntityManager,
      userId: input.auth.sub,
      selfFeature: input.selfFeature,
      tenantFeature: input.tenantFeature,
      requiresTenantFeature,
      tenantId,
    })
    return Boolean(access?.unrestricted === true)
  }

  if (effectiveTargetOrganizationId && tenantId) {
    const requiredAuditFeatures = requiresTenantFeature
      ? [input.selfFeature, input.tenantFeature]
      : [input.selfFeature]
    const orgScope = { tenantId, organizationId: effectiveTargetOrganizationId }
    if (useEntityManager && typeof input.rbac.userHasAllFeaturesWithEntityManager === 'function') {
      if (!input.em) return false
      return (await input.rbac.userHasAllFeaturesWithEntityManager(
        input.em,
        input.auth.sub,
        requiredAuditFeatures,
        orgScope,
      )) === true
    }
    if (!useEntityManager && typeof input.rbac.userHasAllFeatures === 'function') {
      return (await input.rbac.userHasAllFeatures(
        input.auth.sub,
        requiredAuditFeatures,
        orgScope,
      )) === true
    }
    if (typeof input.rbac.userHasAllFeatures === 'function') {
      return (await input.rbac.userHasAllFeatures(
        input.auth.sub,
        requiredAuditFeatures,
        orgScope,
      )) === true
    }
    if (typeof input.rbac.userHasAllFeaturesWithEntityManager === 'function' && input.em) {
      return (await input.rbac.userHasAllFeaturesWithEntityManager(
        input.em,
        input.auth.sub,
        requiredAuditFeatures,
        orgScope,
      )) === true
    }
    const access = await resolveCombinedAuditFeatureAccess({
      rbac: input.rbac,
      em: input.em,
      useEntityManager,
      userId: input.auth.sub,
      selfFeature: input.selfFeature,
      tenantFeature: input.tenantFeature,
      requiresTenantFeature,
      tenantId,
    })
    if (!access) return false
    if (access.unrestricted === true) return true
    return isOrganizationTargetAuthorizedByFeatureAccess(input.em, {
      tenantId,
      targetOrganizationId: effectiveTargetOrganizationId,
      access,
    })
  }

  return true
}

export async function authorizeAuditReplayWithEntityManager(
  em: EntityManager,
  rbac: RbacService,
  log: CommandUndoLogEntry,
  input: ReplayAuthorizationInput,
): Promise<void> {
  const unavailable = () => new CrudHttpError(400, { error: input.unavailableMessage })
  if (!resolveCanonicalAuthSubject(input.auth)) {
    throw unavailable()
  }
  const scope = {
    tenantId: input.auth.tenantId ?? null,
    organizationId: input.organizationId,
  }
  const canReplaySelf = await rbac.userHasAllFeaturesWithEntityManager(
    em,
    input.auth.sub,
    [input.selfFeature],
    scope,
  )
  const canReplayTenant = await rbac.userHasAllFeaturesWithEntityManager(
    em,
    input.auth.sub,
    [input.tenantFeature],
    scope,
  )

  if (!canReplaySelf) throw unavailable()
  if (log.actorUserId && !actionLogBelongsToAuth(log, input.auth) && !canReplayTenant) {
    throw unavailable()
  }
  const actorTenantId = normalizeScopeString(input.auth.tenantId)
  const logTenantId = normalizeScopeString(log.tenantId)
  if (logTenantId !== null && logTenantId !== actorTenantId) {
    throw unavailable()
  }
  const effectiveTargetTenantId = input.targetTenantId !== undefined
    ? normalizeScopeString(input.targetTenantId)
    : (log.tenantId !== undefined ? logTenantId : actorTenantId)
  if (effectiveTargetTenantId !== null && effectiveTargetTenantId !== actorTenantId) {
    throw unavailable()
  }

  const hasExplicitSelection = input.selectedOrganizationId !== undefined
  const hasAllOrganizationsSelection = input.selectedOrganizationId === null
  const allOrganizationsSelected = input.allOrganizationsSelected
    ?? (hasAllOrganizationsSelection && Boolean(input.organizationId))
  const scopedOrganizationId = hasExplicitSelection
    ? (canReplayTenant
        ? input.selectedOrganizationId ?? null
        : (allOrganizationsSelected ? null : (input.selectedOrganizationId ?? input.organizationId ?? null)))
    : (input.organizationId ?? null)
  const organizationScope = await resolveOrganizationScope({
    em,
    rbac: {
      loadAcl: (userId, aclScope) => rbac.loadAclWithEntityManager(em, userId, aclScope),
    },
    auth: input.auth,
    selectedId: hasAllOrganizationsSelection
      ? ALL_ORGANIZATIONS_COOKIE_VALUE
      : (scopedOrganizationId ?? (canReplayTenant ? ALL_ORGANIZATIONS_COOKIE_VALUE : null)),
  })
  if (organizationScope.selectionRejected === true) {
    throw unavailable()
  }
  const allowed = await isAuditReplayScopeAuthorized({
    em,
    rbac,
    auth: input.auth,
    log,
    scope: organizationScope,
    organizationId: scopedOrganizationId,
    allOrganizationsSelected,
    canReplayTenant,
    selfFeature: input.selfFeature,
    tenantFeature: input.tenantFeature,
    targetTenantId: input.targetTenantId,
    targetOrganizationId: input.targetOrganizationId,
    isTenantWide: input.isTenantWide,
    personalNullOrgSelfReplay: input.personalNullOrgSelfReplay,
    includeDeletedOrganization: input.includeDeletedOrganization,
    recordedParentOrganizationId: input.recordedParentOrganizationId,
    useEntityManager: true,
  })
  if (!allowed) {
    if (effectiveTargetTenantId === null && logTenantId !== null && logTenantId === actorTenantId) {
      throw forbidden()
    }
    throw unavailable()
  }
}
