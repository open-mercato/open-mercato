import type {
  CommandHandler,
  CommandReplayAuthorization,
  CommandReplayFeatureRequirement,
  CommandReplayOperation,
  CommandReplayScope,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from './types'
import { actionLogBelongsToAuth } from './actor-subject'
import { forbidden } from '../crud/errors'
import { createLogger } from '../logger'
import { authorizeFeatures } from '../../security/featurePolicy'

const logger = createLogger('shared')

export interface ReplayAclSnapshot {
  readonly isSuperAdmin: boolean
  readonly features: readonly string[]
  readonly organizations: readonly string[] | null
}

export interface ReplayFeatureOrganizationCandidate {
  readonly id: string
  readonly ancestorIds?: readonly string[] | null
}

export interface ReplayFeatureOrganizationAccess {
  readonly unrestricted: boolean
  readonly filterOrganizationIds: (
    organizations: readonly ReplayFeatureOrganizationCandidate[],
  ) => string[]
}

export interface ReplayRbacService {
  loadAcl?(
    userId: string,
    scope: {
      tenantId: string | null
      organizationId: string | null
      tenantWide?: boolean
      includeDeletedOrganization?: boolean
    },
  ): Promise<ReplayAclSnapshot>
  loadAclWithEntityManager?(
    em: unknown,
    userId: string,
    scope: {
      tenantId: string | null
      organizationId: string | null
      tenantWide?: boolean
      includeDeletedOrganization?: boolean
    },
  ): Promise<ReplayAclSnapshot>
  userHasAllFeatures?(
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
  userHasAllFeaturesWithEntityManager?(
    em: unknown,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
  resolveFeatureOrganizationAccess?(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<ReplayFeatureOrganizationAccess>
  resolveFeatureOrganizationAccessWithEntityManager?(
    em: unknown,
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<ReplayFeatureOrganizationAccess>
}

export interface ResolvedReplayScope {
  readonly tenantId: string | null
  readonly organizationId: string | null
  readonly effectiveOrganizationId: string | null
  readonly isTenantWide: boolean
  readonly personalNullOrgSelfReplay: boolean
  readonly includeDeletedOrganization: boolean
  readonly recordedParentOrganizationId: string | null
  readonly targetDeleted?: boolean
}

export type ReplayAuthorizationDenialReason =
  | 'missing_auth'
  | 'missing_policy'
  | 'denied_policy'
  | 'missing_custom_hook'
  | 'tenant_mismatch'
  | 'missing_rbac_service'
  | 'invalid_feature_requirement'
  | 'superadmin_required'
  | 'missing_features'

export interface CommandReplayEvaluationResult {
  readonly allowed: boolean
  readonly reason?: ReplayAuthorizationDenialReason | 'system_actor' | 'custom' | 'authorized'
  readonly resolvedScope?: ResolvedReplayScope
}

export interface EvaluateCommandReplayAuthorizationArgs {
  readonly handler: Pick<CommandHandler<unknown, unknown>, 'id' | 'replayAuthorization' | 'authorizeReplay'>
  readonly operation: CommandReplayOperation
  readonly logEntry: CommandUndoLogEntry
  readonly ctx: CommandRuntimeContext
  readonly em?: unknown
  readonly rbacService?: ReplayRbacService | null
  /** Optional pre-resolved scope to avoid duplicate `resolveScope` calls across layers. */
  readonly preResolvedScope?: ResolvedReplayScope | null
}

function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeReplayFeatureRequirement(
  requirement: CommandReplayFeatureRequirement | undefined,
): readonly (readonly string[])[] | null {
  if (!Array.isArray(requirement) || requirement.length === 0) return null
  const first = requirement[0]
  if (Array.isArray(first)) {
    const sets: string[][] = []
    for (const entry of requirement) {
      if (!Array.isArray(entry) || entry.length === 0) return null
      const normalizedSet: string[] = []
      for (const feature of entry) {
        if (typeof feature !== 'string') return null
        const trimmed = feature.trim()
        if (!trimmed) return null
        normalizedSet.push(trimmed)
      }
      sets.push(normalizedSet)
    }
    return sets
  }

  const singleSet: string[] = []
  for (const feature of requirement) {
    if (typeof feature !== 'string') return null
    const trimmed = feature.trim()
    if (!trimmed) return null
    singleSet.push(trimmed)
  }
  return singleSet.length > 0 ? [singleSet] : null
}

export function hasCustomReplayPolicy(
  policy: CommandReplayAuthorization | undefined,
): policy is Extract<CommandReplayAuthorization, { readonly custom: true }> {
  return Boolean(policy && 'custom' in policy && policy.custom === true)
}

export function hasDenyReplayPolicy(
  policy: CommandReplayAuthorization | undefined,
): policy is Extract<CommandReplayAuthorization, { readonly deny: true }> {
  return Boolean(policy && 'deny' in policy && policy.deny === true)
}

export async function resolveEffectiveReplayScope(args: {
  policy: CommandReplayAuthorization | undefined
  operation: CommandReplayOperation
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<ResolvedReplayScope> {
  const { policy, operation, ctx, logEntry, em } = args
  const defaultScope: CommandReplayScope = {
    tenantId: logEntry.tenantId === undefined
      ? normalizeScopeId(ctx.auth?.tenantId)
      : normalizeScopeId(logEntry.tenantId),
    organizationId: normalizeScopeId(logEntry.organizationId),
  }

  let rawScope: CommandReplayScope = defaultScope
  const policyTenantWide = Boolean(
    policy && !hasDenyReplayPolicy(policy) && !hasCustomReplayPolicy(policy) && policy.tenantWide === true,
  )
  const resolveScope = policy && !hasDenyReplayPolicy(policy) && !hasCustomReplayPolicy(policy)
    ? policy.resolveScope
    : undefined

  if (typeof resolveScope === 'function') {
    const resolved = await resolveScope({
      operation,
      ctx,
      logEntry,
      em,
    })
    rawScope = {
      tenantId: normalizeScopeId(resolved?.tenantId),
      organizationId: normalizeScopeId(resolved?.organizationId),
      tenantWide: resolved?.tenantWide === true,
      includeDeletedOrganization: resolved?.includeDeletedOrganization === true,
      recordedParentOrganizationId: normalizeScopeId(resolved?.recordedParentOrganizationId),
      targetDeleted: typeof resolved?.targetDeleted === 'boolean' ? resolved.targetDeleted : undefined,
      personalNullOrgSelfReplay: resolved?.personalNullOrgSelfReplay === true,
    }
  }

  const personalNullOrgSelfReplay = Boolean(
    rawScope.personalNullOrgSelfReplay === true
    && rawScope.tenantId !== null
    && rawScope.organizationId === null
    && !policyTenantWide
    && rawScope.tenantWide !== true
    && ctx.auth
    && actionLogBelongsToAuth(logEntry, ctx.auth),
  )

  const isTenantWide = !personalNullOrgSelfReplay && Boolean(
    policyTenantWide
    || rawScope.tenantWide === true
    || rawScope.organizationId === null,
  )

  const effectiveOrganizationId = personalNullOrgSelfReplay
    ? (normalizeScopeId(ctx.selectedOrganizationId) ?? normalizeScopeId(ctx.auth?.orgId))
    : rawScope.organizationId

  return {
    tenantId: rawScope.tenantId,
    organizationId: rawScope.organizationId,
    effectiveOrganizationId,
    isTenantWide,
    personalNullOrgSelfReplay,
    includeDeletedOrganization: rawScope.includeDeletedOrganization === true,
    recordedParentOrganizationId: rawScope.recordedParentOrganizationId ?? null,
    targetDeleted: rawScope.targetDeleted,
  }
}

function resolveRbacService(
  explicit: ReplayRbacService | null | undefined,
  ctx: CommandRuntimeContext,
): ReplayRbacService | null {
  if (explicit !== undefined) return explicit
  try {
    const resolved = ctx.container?.resolve?.('rbacService') as ReplayRbacService | undefined
    if (resolved && typeof resolved === 'object') return resolved
  } catch {
    return null
  }
  return null
}

async function loadLiveAcl(
  rbac: ReplayRbacService,
  em: unknown,
  userId: string,
  scope: {
    tenantId: string | null
    organizationId: string | null
    tenantWide?: boolean
    includeDeletedOrganization?: boolean
  },
): Promise<ReplayAclSnapshot | null> {
  if (typeof rbac.loadAclWithEntityManager === 'function') {
    if (!em) return null
    return rbac.loadAclWithEntityManager(em, userId, scope)
  }
  if (typeof rbac.loadAcl === 'function') {
    return rbac.loadAcl(userId, scope)
  }
  return null
}

async function checkLiveFeatures(
  rbac: ReplayRbacService,
  em: unknown,
  userId: string,
  required: readonly string[],
  scope: { tenantId: string | null; organizationId: string | null },
): Promise<boolean> {
  if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
    if (!em) return false
    return rbac.userHasAllFeaturesWithEntityManager(em, userId, [...required], scope)
  }
  if (typeof rbac.userHasAllFeatures === 'function') {
    return rbac.userHasAllFeatures(userId, [...required], scope)
  }
  return false
}

function aclAllowsOrganizationScope(
  acl: ReplayAclSnapshot,
  organizationId: string | null,
  tenantWide = false,
): boolean {
  if (acl.isSuperAdmin || !acl.organizations) return true
  if (acl.organizations.includes('__all__')) return true
  if (tenantWide) return false
  if (!organizationId) return acl.organizations.length > 0
  return acl.organizations.includes(organizationId)
}

function aclSatisfiesAnyFeatureSet(
  acl: ReplayAclSnapshot | null,
  featureSets: readonly (readonly string[])[],
  scope: { organizationId: string | null; tenantWide?: boolean },
): boolean {
  if (!acl) return false
  const scopeAllowed = aclAllowsOrganizationScope(acl, scope.organizationId, scope.tenantWide === true)
  return featureSets.some((featureSet) => authorizeFeatures(featureSet, {
    grantedFeatures: acl.isSuperAdmin ? ['*'] : acl.features,
    unrestricted: acl.isSuperAdmin,
    scopeAllowed,
  }))
}

async function checkLiveTenantWideFeatures(
  rbac: ReplayRbacService,
  em: unknown,
  userId: string,
  featureSets: readonly (readonly string[])[],
  tenantId: string,
): Promise<boolean> {
  if (typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function') {
    if (!em) return false
    for (const featureSet of featureSets) {
      const access = await rbac.resolveFeatureOrganizationAccessWithEntityManager(
        em,
        userId,
        [...featureSet],
        { tenantId },
      )
      if (access?.unrestricted === true) return true
    }
    return false
  }
  if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
    for (const featureSet of featureSets) {
      const access = await rbac.resolveFeatureOrganizationAccess(
        userId,
        [...featureSet],
        { tenantId },
      )
      if (access?.unrestricted === true) return true
    }
    return false
  }

  // Fallback only for minimal test doubles omitting resolveFeatureOrganizationAccess*:
  // uses the tenantWide: true ACL projection.
  const acl = await loadLiveAcl(rbac, em, userId, {
    tenantId,
    organizationId: null,
    tenantWide: true,
  })
  return aclSatisfiesAnyFeatureSet(acl, featureSets, { organizationId: null, tenantWide: true })
}

export async function evaluateCommandReplayAuthorization(
  args: EvaluateCommandReplayAuthorizationArgs,
): Promise<CommandReplayEvaluationResult> {
  const { handler, operation, logEntry, ctx, em } = args

  // 1. Actor, api_key:, & systemActor rules (evaluated BEFORE policy lookup)
  if (ctx.systemActor === true && !ctx.auth) {
    return { allowed: true, reason: 'system_actor' }
  }
  if (!ctx.auth || typeof ctx.auth.sub !== 'string' || ctx.auth.sub.trim().length === 0) {
    return { allowed: false, reason: 'missing_auth' }
  }
  const auth = ctx.auth
  const userId = auth.sub.trim()

  // 2. Policy lookup — fail closed when missing
  const policy = handler.replayAuthorization
  if (!policy) {
    logger.warn('Command replay denied: missing replayAuthorization policy', {
      commandId: handler.id,
      operation,
    })
    return { allowed: false, reason: 'missing_policy' }
  }

  // 3. Explicit deny policy (all authenticated actors including superadmins & API keys)
  if (hasDenyReplayPolicy(policy)) {
    return { allowed: false, reason: 'denied_policy' }
  }

  // 4. Custom policy (delegates to handler.authorizeReplay)
  if (hasCustomReplayPolicy(policy)) {
    if (typeof handler.authorizeReplay !== 'function') {
      logger.warn('Command replay denied: custom replayAuthorization missing authorizeReplay hook', {
        commandId: handler.id,
        operation,
      })
      return { allowed: false, reason: 'missing_custom_hook' }
    }
    return { allowed: true, reason: 'custom' }
  }

  // 5. Validate log tenant before scope resolution, then resolve target scope
  const actorTenantId = normalizeScopeId(auth.tenantId)
  const logTenantId = normalizeScopeId(logEntry.tenantId)
  if (logTenantId !== null && actorTenantId !== logTenantId) {
    return { allowed: false, reason: 'tenant_mismatch' }
  }
  const resolvedScope = args.preResolvedScope ?? await resolveEffectiveReplayScope({
    policy,
    operation,
    ctx,
    logEntry,
    em,
  })
  if (resolvedScope.tenantId !== null && actorTenantId !== resolvedScope.tenantId) {
    return { allowed: false, reason: 'tenant_mismatch', resolvedScope }
  }

  // 6. Resolve RBAC service
  const rbac = resolveRbacService(args.rbacService, ctx)
  if (!rbac) {
    return { allowed: false, reason: 'missing_rbac_service', resolvedScope }
  }

  // 7. Superadmin check when required
  let globalSuperAdminVerified = false
  if (policy.requireSuperAdmin === true) {
    const acl = await loadLiveAcl(rbac, em, userId, {
      tenantId: resolvedScope.tenantId,
      organizationId: null,
      tenantWide: true,
    })
    if (!acl || acl.isSuperAdmin !== true) {
      return { allowed: false, reason: 'superadmin_required', resolvedScope }
    }
    if (!resolvedScope.tenantId) {
      globalSuperAdminVerified = true
    }
  }

  // 8. Select feature requirement for operation
  let featureSets: readonly (readonly string[])[] | null = null
  if (operation === 'undo' && policy.selfUndoFeatures !== undefined && actionLogBelongsToAuth(logEntry, auth)) {
    const selfSets = normalizeReplayFeatureRequirement(policy.selfUndoFeatures)
    if (!selfSets) {
      return { allowed: false, reason: 'invalid_feature_requirement', resolvedScope }
    }
    const fallbackRequirement = policy.undoFeatures ?? policy.features
    if (fallbackRequirement !== undefined) {
      const fallbackSets = normalizeReplayFeatureRequirement(fallbackRequirement)
      if (!fallbackSets) {
        return { allowed: false, reason: 'invalid_feature_requirement', resolvedScope }
      }
      featureSets = [...selfSets, ...fallbackSets]
    } else {
      featureSets = selfSets
    }
  } else {
    const selectedRequirement = operation === 'undo'
      ? (policy.undoFeatures ?? policy.features)
      : (policy.redoFeatures ?? policy.features)
    if (selectedRequirement === undefined) {
      if (policy.requireSuperAdmin !== true) {
        return { allowed: false, reason: 'invalid_feature_requirement', resolvedScope }
      }
    } else {
      featureSets = normalizeReplayFeatureRequirement(selectedRequirement)
      if (!featureSets) {
        return { allowed: false, reason: 'invalid_feature_requirement', resolvedScope }
      }
    }
  }

  if (featureSets !== null) {
    let featureAllowed = false
    if (!resolvedScope.tenantId) {
      // I1: tenant-less / global rows (e.g. feature_toggles.global.*, content.legal_document_domains.*)
      if (!globalSuperAdminVerified) {
        const globalAcl = await loadLiveAcl(rbac, em, userId, {
          tenantId: null,
          organizationId: null,
          tenantWide: true,
        })
        globalSuperAdminVerified = Boolean(globalAcl?.isSuperAdmin === true)
      }
      if (globalSuperAdminVerified) {
        const hasFeatureMethod = (
          typeof rbac.userHasAllFeaturesWithEntityManager === 'function'
          || typeof rbac.userHasAllFeatures === 'function'
        )
        for (const featureSet of featureSets) {
          const passed = hasFeatureMethod
            ? await checkLiveFeatures(rbac, em, userId, featureSet, {
                tenantId: null,
                organizationId: null,
              })
            : authorizeFeatures(featureSet, { grantedFeatures: ['*'], unrestricted: true })
          if (passed) {
            featureAllowed = true
            break
          }
        }
      }
    } else if (resolvedScope.isTenantWide) {
      featureAllowed = await checkLiveTenantWideFeatures(
        rbac,
        em,
        userId,
        featureSets,
        resolvedScope.tenantId,
      )
    } else if (resolvedScope.includeDeletedOrganization) {
      const targetAcl = await loadLiveAcl(rbac, em, userId, {
        tenantId: resolvedScope.tenantId,
        organizationId: resolvedScope.effectiveOrganizationId,
        includeDeletedOrganization: true,
      })
      featureAllowed = aclSatisfiesAnyFeatureSet(targetAcl, featureSets, {
        organizationId: resolvedScope.effectiveOrganizationId,
      })
      const isOrgPinnedApiKey = (auth.isApiKey === true || userId.startsWith('api_key:'))
        && normalizeScopeId(auth.orgId) !== null
      if (
        !featureAllowed
        && !isOrgPinnedApiKey
        && resolvedScope.recordedParentOrganizationId
        && resolvedScope.targetDeleted === true
      ) {
        const hasFeatureAccessResolver = (
          typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function'
          || typeof rbac.resolveFeatureOrganizationAccess === 'function'
        )
        if (resolvedScope.effectiveOrganizationId && hasFeatureAccessResolver) {
          for (const featureSet of featureSets) {
            const access = typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function'
              ? (em
                  ? await rbac.resolveFeatureOrganizationAccessWithEntityManager(em, userId, featureSet, {
                      tenantId: resolvedScope.tenantId,
                    })
                  : null)
              : typeof rbac.resolveFeatureOrganizationAccess === 'function'
                ? await rbac.resolveFeatureOrganizationAccess(userId, featureSet, {
                    tenantId: resolvedScope.tenantId,
                  })
                : null
            if (
              access
              && (
                access.unrestricted
                || access.filterOrganizationIds([{
                  id: resolvedScope.effectiveOrganizationId,
                  ancestorIds: [resolvedScope.recordedParentOrganizationId],
                }]).includes(resolvedScope.effectiveOrganizationId)
              )
            ) {
              featureAllowed = true
              break
            }
          }
        } else {
          const parentAcl = await loadLiveAcl(rbac, em, userId, {
            tenantId: resolvedScope.tenantId,
            organizationId: resolvedScope.recordedParentOrganizationId,
            includeDeletedOrganization: true,
          })
          featureAllowed = aclSatisfiesAnyFeatureSet(parentAcl, featureSets, {
            organizationId: resolvedScope.recordedParentOrganizationId,
          })
        }
      }
    } else {
      for (const featureSet of featureSets) {
        const passed = await checkLiveFeatures(rbac, em, userId, featureSet, {
          tenantId: resolvedScope.tenantId,
          organizationId: resolvedScope.effectiveOrganizationId,
        })
        if (passed) {
          featureAllowed = true
          break
        }
      }
    }

    if (!featureAllowed) {
      return { allowed: false, reason: 'missing_features', resolvedScope }
    }
  }

  return { allowed: true, reason: 'authorized', resolvedScope }
}

export async function enforceCommandReplayAuthorization(
  args: EvaluateCommandReplayAuthorizationArgs,
): Promise<void> {
  const result = await evaluateCommandReplayAuthorization(args)
  if (!result.allowed) {
    throw forbidden('Forbidden')
  }
}
