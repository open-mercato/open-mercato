import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureScopedOrganizationIds, resolveOrganizationScope } from './organizationScope'
import { resolveOrganizationScopeFilter } from './organizationScopeFilter'

type AiToolScopeContext = {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  apiKeyId?: string | null
  principalApiKeyId?: string
  container: AwilixContainer
  tool?: { requiredFeatures?: readonly string[] }
}

export type AiToolScope = {
  tenantId: string
  organizationId: string | null
  organizationIds: string[] | undefined
  denyAll: boolean
  where: { tenantId: string; organizationId?: { $in: string[] } }
}

export async function resolveAiToolScope(ctx: AiToolScopeContext): Promise<AiToolScope> {
  const tenantId = ctx.tenantId
  if (!tenantId?.trim()) throw new Error('[internal] Tenant context is required for AI tools')

  const denyScope: AiToolScope = {
    tenantId,
    organizationId: null,
    organizationIds: [],
    denyAll: true,
    where: { tenantId, organizationId: { $in: [] } },
  }
  const keyId = ctx.principalApiKeyId ?? ctx.apiKeyId
  const subject = keyId ? `api_key:${keyId}` : ctx.userId
  if (!subject) return denyScope

  const em = ctx.container.resolve<EntityManager>('em', { allowUnregistered: true })
  const rbac = ctx.container.resolve<RbacService>('rbacService', { allowUnregistered: true })
  if (!em || !rbac) return denyScope

  const auth = { sub: subject, tenantId, orgId: ctx.organizationId }
  const scope = await resolveOrganizationScope({
    em,
    rbac: {
      async loadAcl(userId, context) {
        const acl = await rbac.loadAcl(userId, context)
        return acl.isSuperAdmin || acl.features.length > 0 ? acl : { ...acl, organizations: [] }
      },
    },
    auth,
    selectedId: ctx.organizationId,
  })
  if (scope.tenantId !== tenantId || scope.selectionRejected || scope.filterIds?.length === 0) return denyScope

  const { organizationIds } = resolveOrganizationScopeFilter(scope, auth)
  const requiredFeatures = ctx.tool?.requiredFeatures
  const featureOrganizationIds = requiredFeatures?.length && typeof rbac.resolveFeatureOrganizationAccess === 'function'
    ? await resolveFeatureScopedOrganizationIds({
        em,
        rbac,
        subject,
        tenantId,
        organizationIds: organizationIds ?? null,
        requiredFeatures,
      })
    : null
  if (scope.selectedId && featureOrganizationIds && !featureOrganizationIds.includes(scope.selectedId)) {
    return denyScope
  }
  const allowedIds = featureOrganizationIds ?? organizationIds
  if (allowedIds?.length === 0) return denyScope
  const effectiveOrganizationId = scope.selectedId ?? null

  return {
    tenantId,
    organizationId: effectiveOrganizationId,
    organizationIds: allowedIds,
    denyAll: false,
    where: { tenantId, ...(allowedIds ? { organizationId: { $in: allowedIds } } : {}) },
  }
}

export function isInAiToolScope(
  record: { tenantId?: string | null; organizationId?: string | null },
  scope: AiToolScope,
): boolean {
  return !scope.denyAll && record.tenantId === scope.tenantId
    && (scope.organizationIds === undefined || scope.organizationIds.includes(record.organizationId ?? ''))
}
