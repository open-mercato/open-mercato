import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import {
  SELECTED_ORGANIZATION_COOKIE,
  isAllOrganizationsSelection,
} from '@open-mercato/core/modules/directory/constants'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  getSelectedOrganizationFromRequest,
  resolveFeatureCheckContext,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { MCP_TOOL_POLICY_MANAGE_FEATURE } from '../commands/mcp-tool-policies'

const logger = createLogger('ai_assistant').child({ component: 'mcp-policy-scope' })

export type ResolvedMcpPolicyRequestScope = {
  tenantId: string
  organizationId: string | null
  organizationName: string | null
  scope: OrganizationScope
  canManage: boolean
  hasManageFeature: boolean
  hasTenantWideAuthority: boolean
}

type ScopeRequest = Request | {
  cookies?: { get: (name: string) => { value: string } | undefined }
  headers?: { get(name: string): string | null }
  method?: string
}

function normalizeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Shared scope and authority resolver for `/api/ai_assistant/mcp-policies` and
 * `GET /api/ai_assistant/tools?view=mcp`.
 *
 * Prevents dispatcher-narrowing bypass on `om_selected_org=__all__`, enforces
 * missing-tenant (400), empty-scope (403), rejected-selection (422 + cookie clear
 * on GET), and tenant-wide `unrestricted` write authority (`403 tenant_wide_authority_required`).
 */
export async function resolveMcpPolicyRequestScope(params: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: ScopeRequest
  requireManage?: boolean
  loadOrganizationName?: boolean
}): Promise<ResolvedMcpPolicyRequestScope> {
  const { container, auth, request, requireManage = false, loadOrganizationName = false } = params
  const { translate } = await resolveTranslations()

  const { organizationId: checkedOrgId, scope } = await resolveFeatureCheckContext({
    container,
    auth,
    request,
  })

  const tenantId = normalizeId(scope.tenantId) ?? normalizeId(auth.tenantId)
  if (!tenantId) {
    throw new CrudHttpError(400, {
      error: translate(
        'ai_assistant.mcpPolicies.errors.tenantRequired',
        'A tenant context is required to access MCP tool policies.',
      ),
      code: 'tenant_required',
    })
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden(
      translate(
        'ai_assistant.mcpPolicies.errors.organizationAccessDenied',
        'Access to the requested organization scope is denied.',
      ),
    )
  }

  if (scope.selectionRejected) {
    const method = typeof (request as { method?: unknown }).method === 'string'
      ? (request as { method: string }).method.toUpperCase()
      : 'GET'
    const headers = method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }

  const rawSelectedOrg = getSelectedOrganizationFromRequest(request)
  const allOrgsSelected =
    isAllOrganizationsSelection(rawSelectedOrg) ||
    (isSuperAdminAuth(auth) && (auth.orgId ?? null) === null && scope.selectedId === null && !rawSelectedOrg) ||
    (scope.selectedId === null && scope.filterIds === null)

  const targetOrganizationId = allOrgsSelected ? null : (scope.selectedId ?? checkedOrgId ?? null)

  const rbacService = container.resolve<RbacService>('rbacService', { allowUnregistered: true })
  const hasManageFeature =
    rbacService && typeof rbacService.userHasAllFeatures === 'function'
      ? await rbacService.userHasAllFeatures(
          auth.sub,
          [MCP_TOOL_POLICY_MANAGE_FEATURE],
          { tenantId, organizationId: targetOrganizationId },
        )
      : false

  let hasTenantWideAuthority = false
  if (targetOrganizationId === null) {
    if (hasManageFeature) {
      if (isSuperAdminAuth(auth)) {
        hasTenantWideAuthority = true
      } else if (typeof rbacService.resolveFeatureOrganizationAccess === 'function') {
        const access = await rbacService.resolveFeatureOrganizationAccess(
          auth.sub,
          [MCP_TOOL_POLICY_MANAGE_FEATURE],
          { tenantId },
        )
        hasTenantWideAuthority = access?.unrestricted === true
      }
    }
  } else {
    hasTenantWideAuthority = hasManageFeature
  }

  const canManage = targetOrganizationId === null
    ? hasManageFeature && hasTenantWideAuthority
    : hasManageFeature

  if (requireManage) {
    if (!hasManageFeature) {
      throw forbidden(
        translate(
          'ai_assistant.mcpPolicies.errors.managePermissionRequired',
          'Managing MCP tool policies requires the ai_assistant.mcp_policies.manage permission.',
        ),
      )
    }
    if (targetOrganizationId === null && !hasTenantWideAuthority) {
      throw new CrudHttpError(403, {
        error: translate(
          'ai_assistant.mcpPolicies.errors.tenantWideAuthorityRequired',
          'Tenant-wide MCP policy authority is required when "All organizations" is selected.',
        ),
        code: 'tenant_wide_authority_required',
      })
    }
  }

  let organizationName: string | null = null
  if (loadOrganizationName && targetOrganizationId !== null) {
    try {
      const em = container.resolve<EntityManager>('em', { allowUnregistered: true })
      if (em && typeof em.findOne === 'function') {
        const org = await findOneWithDecryption(
          em,
          Organization,
          {
            id: targetOrganizationId,
            tenant: tenantId,
            deletedAt: null,
          },
          undefined,
          { tenantId, organizationId: targetOrganizationId },
        )
        if (org?.name) organizationName = String(org.name)
      }
    } catch (error) {
      logger.warn('Failed to resolve organization name for MCP policy scope', {
        err: error,
        tenantId,
        organizationId: targetOrganizationId,
      })
      reportTelemetryError(error, {
        module: 'ai_assistant',
        code: 'ai_assistant.mcp_policy_org_name_lookup_failed',
        attributes: { tenantId, organizationId: targetOrganizationId },
      })
      organizationName = null
    }
  }

  return {
    tenantId,
    organizationId: targetOrganizationId,
    organizationName,
    scope,
    canManage,
    hasManageFeature,
    hasTenantWideAuthority,
  }
}
