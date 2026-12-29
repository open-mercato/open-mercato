import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type {
  OrganizationScopeService,
  OrganizationScopeRequest,
} from '@open-mercato/shared/lib/auth/principal-service'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { checkFeatureSetsWithLegacy } from '@open-mercato/shared/security/featurePolicy'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  resolveFeatureCheckContext,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScope,
  resolveOrganizationScopeForRequest,
} from '../utils/organizationScope'
import { isAllOrganizationsSelection } from '../constants'

type OrganizationScopeRbac = {
  invalidateUserCache(userId: string, tenantId?: string | null): Promise<void>
  loadAcl(
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
  resolveFeatureOrganizationAccess?: RbacService['resolveFeatureOrganizationAccess']
}

export class DefaultOrganizationScopeService implements OrganizationScopeService {
  constructor(
    private readonly em: EntityManager,
    private readonly rbac: OrganizationScopeRbac,
    private readonly container: AwilixContainer,
  ) {}

  private async narrowResolvedScopeByFeatures(
    scope: Awaited<ReturnType<typeof resolveOrganizationScope>>,
    input: {
      auth: AuthContext | null | undefined
      selectedId?: string | null
      requiredFeatures?: readonly string[]
    },
  ) {
    if (
      !input.auth?.sub
      || !scope.tenantId
      || !Array.isArray(input.requiredFeatures)
      || input.requiredFeatures.length === 0
      || typeof this.rbac.resolveFeatureOrganizationAccess !== 'function'
      || (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    ) {
      return scope
    }
    const approvedIds = await resolveFeatureScopedOrganizationIds({
      em: this.em,
      rbac: { resolveFeatureOrganizationAccess: this.rbac.resolveFeatureOrganizationAccess.bind(this.rbac) },
      subject: input.auth.sub,
      tenantId: scope.tenantId,
      organizationIds: scope.allowedIds ?? null,
      requiredFeatures: input.requiredFeatures,
    })
    if (!approvedIds) return scope
    const allowedSet = new Set(approvedIds)
    const nextAllowedIds = Array.isArray(scope.allowedIds)
      ? scope.allowedIds.filter((id) => allowedSet.has(id))
      : approvedIds
    const finalAllowedSet = new Set(nextAllowedIds)
    const nextSelectedId = scope.selectedId && finalAllowedSet.has(scope.selectedId) ? scope.selectedId : null
    const rawRequested = typeof input.selectedId === 'string' ? input.selectedId.trim() : null
    const explicitConcrete = rawRequested && !isAllOrganizationsSelection(rawRequested) ? rawRequested : null
    const selectedRejectedByFeature = scope.selectedId !== null && nextSelectedId === null
    const selectionRejected = scope.selectionRejected === true
      || selectedRejectedByFeature
      || (explicitConcrete !== null && nextSelectedId !== explicitConcrete)
    const nextFilterIds = (selectionRejected && (explicitConcrete !== null || selectedRejectedByFeature))
      ? []
      : Array.isArray(scope.filterIds)
        ? scope.filterIds.filter((id) => finalAllowedSet.has(id))
        : [...nextAllowedIds]
    return {
      ...scope,
      selectedId: nextSelectedId,
      filterIds: nextFilterIds,
      allowedIds: nextAllowedIds,
      ...(selectionRejected ? { selectionRejected: true } : {}),
    }
  }

  async resolve(input: {
    auth: AuthContext | null | undefined
    selectedId?: string | null
    tenantId?: string | null
    freshAcl?: boolean
    requiredFeatures?: readonly string[]
  }) {
    const auth = input.auth
    if (input.freshAcl && auth?.sub) {
      return this.resolveFresh({
        auth,
        selectedId: input.selectedId,
        tenantId: input.tenantId,
        requiredFeatures: input.requiredFeatures,
      }).then((result) => result.scope)
    }
    const scope = await resolveOrganizationScope({
      em: this.em,
      rbac: this.rbac as Parameters<typeof resolveOrganizationScope>[0]['rbac'],
      auth: input.auth,
      selectedId: input.selectedId,
      tenantId: input.tenantId,
    })
    return this.narrowResolvedScopeByFeatures(scope, input)
  }

  async resolveFresh(input: {
    auth: NonNullable<AuthContext>
    selectedId?: string | null
    tenantId?: string | null
    requiredFeatures?: readonly string[]
  }) {
    const effectiveTenantId = input.tenantId ?? input.auth.tenantId ?? null
    await this.rbac.invalidateUserCache(input.auth.sub, effectiveTenantId)
    const acl = await this.rbac.loadAcl(input.auth.sub, {
      tenantId: effectiveTenantId,
      organizationId: input.selectedId ?? input.auth.orgId ?? null,
    })
    const freshRbac: Parameters<typeof resolveOrganizationScope>[0]['rbac'] = {
      loadAcl: async () => acl,
    }
    const baseScope = await resolveOrganizationScope({
      em: this.em,
      rbac: freshRbac,
      auth: input.auth,
      selectedId: input.selectedId,
      tenantId: input.tenantId,
    })
    const scope = await this.narrowResolvedScopeByFeatures(baseScope, input)
    return { scope, acl }
  }

  resolveForRequest(input: {
    auth: AuthContext | null | undefined
    request?: OrganizationScopeRequest
    selectedId?: string | null
    tenantId?: string | null
  }) {
    return resolveOrganizationScopeForRequest({
      container: this.container,
      auth: input.auth,
      request: input.request,
      selectedId: input.selectedId,
      tenantId: input.tenantId,
    })
  }

  async authorizeFeatureRead(input: {
    auth: NonNullable<AuthContext>
    request: Request
    requiredFeatures: string[]
    legacyFeatureSets?: string[][]
  }): Promise<boolean> {
    const { scope, organizationId, allowedOrganizationIds, outsideScope } = await resolveFeatureCheckContext({
      container: this.container,
      ...input,
    })
    if (outsideScope) return false
    if (allowedOrganizationIds?.length === 0 || scope.filterIds?.length === 0) return false

    const rbac = this.container.resolve<Pick<RbacService, 'userHasAllFeatures'>>('rbacService')
    const effectiveOrganizationId = scope.selectedId
      ?? (organizationId && (!Array.isArray(allowedOrganizationIds) || allowedOrganizationIds.includes(organizationId))
        ? organizationId
        : allowedOrganizationIds?.[0] ?? organizationId)
    const featureScope = {
      tenantId: scope.tenantId ?? input.auth.tenantId ?? null,
      organizationId: effectiveOrganizationId,
    }
    return checkFeatureSetsWithLegacy(
      input.requiredFeatures,
      input.legacyFeatureSets,
      (features) => rbac.userHasAllFeatures(input.auth.sub, features, featureScope),
    )
  }
}
