import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'

// §API Contracts (intro paragraph): "every referenced `promotionId`/`codeId` is checked
// for tenant/organization ownership before use (a mismatch answers identically to 'not
// found' — no cross-tenant existence oracle)." The generic `ensureTenantScope`/
// `ensureOrganizationScope` helpers (`@open-mercato/shared/lib/commands/scope`) throw a
// 403 on a scope mismatch, which is the right default for most commands but reveals that
// a record with that id exists under a different tenant/org — exactly the oracle this
// module's own contract text forbids. `GET /api/promotions/[id]` already implements the
// "mismatch == not found" policy directly (see its own comment); this helper gives every
// OTHER promotions command (`promotions.promotion.update`/`.delete`,
// `promotions.rule_tree.reconcile`, `promotions.promotion.reorder`,
// `promotions.code.update`/`.delete`) the same behavior without re-deriving the
// underlying authorization logic — while also failing closed on rejected/empty/filtered
// organization scopes.
export function assertPromotionScopeOrNotFound(
  ctx: CommandRuntimeContext,
  promotion: { tenantId: string; organizationId: string },
  notFoundMessage = 'promotions.errors.not_found',
): void {
  const scope = ctx.organizationScope
  if (scope) {
    if (isUnresolvedScopeSentinel(scope)) {
      throw notFound(notFoundMessage)
    }
    throwIfSelectionRejected(scope, ctx.request)
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      throw notFound(notFoundMessage)
    }
    const scopeTenantId = normalizeScopeId(scope.tenantId)
    if (scopeTenantId && scopeTenantId !== promotion.tenantId) {
      throw notFound(notFoundMessage)
    }
    if (!isOrganizationAllowedByScope(scope, promotion.organizationId)) {
      throw notFound(notFoundMessage)
    }
  }
  if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(promotion.organizationId)) {
    throw notFound(notFoundMessage)
  }
  try {
    ensureTenantScope(ctx, promotion.tenantId, notFoundMessage)
    ensureOrganizationScope(ctx, promotion.organizationId)
  } catch (err) {
    if (isCrudHttpError(err) && err.status === 403) {
      throw notFound(notFoundMessage)
    }
    throw err
  }
}

export function resolveCommandActorScope(
  ctx: CommandRuntimeContext,
  errorMessage: string,
): { tenantId: string; organizationId: string } {
  const scope = ctx.organizationScope
  if (scope) {
    if (isUnresolvedScopeSentinel(scope)) {
      throw new CrudHttpError(400, {
        error: errorMessage,
        code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      })
    }
    throwIfSelectionRejected(scope, ctx.request)
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      throw forbidden()
    }
  }
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) {
    throw forbidden()
  }

  const authTenantId = normalizeScopeId(ctx.auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  if (scope && scopeTenantId && authTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(ctx.auth)) {
    throw forbidden()
  }
  const tenantId = scopeTenantId ?? authTenantId
  const ctxSelectedId = normalizeScopeId(ctx.selectedOrganizationId)
  const scopeSelectedId = normalizeScopeId(scope?.selectedId)
  if (scope && ctxSelectedId && scopeSelectedId && ctxSelectedId !== scopeSelectedId) {
    throw forbidden()
  }

  // When `ctx.organizationScope` is present, never fall back to raw `ctx.auth?.orgId`.
  // Preserve `ctx.auth?.orgId` fallback only for in-process/worker callers that pass
  // `organizationScope: null`.
  const organizationId = scope
    ? (ctxSelectedId ?? scopeSelectedId)
    : (ctxSelectedId ?? normalizeScopeId(ctx.auth?.orgId))

  if (!tenantId) {
    throw new CrudHttpError(400, { error: errorMessage })
  }
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: errorMessage,
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }

  ensureTenantScope(ctx, tenantId)
  if (scope && !isOrganizationAllowedByScope(scope, organizationId)) {
    throw forbidden()
  }
  if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(organizationId)) {
    throw forbidden()
  }
  ensureOrganizationScope(ctx, organizationId)

  return { tenantId, organizationId }
}
