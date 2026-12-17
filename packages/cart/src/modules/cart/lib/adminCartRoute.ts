import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Cart } from '../data/entities'
import type { CartKind } from '../data/entities'
import { organizationIdsFromCartScope } from './adminCartScope'

export const CART_PROPOSALS_VIEW_FEATURE = 'cart.proposals.view'

export type AdminCartAccess = {
  auth: NonNullable<AuthContext> & { tenantId: string }
  scope: OrganizationScope | null
  organizationIds: string[] | null
}

export function adminCartNotFound(translate: TranslateWithFallbackFn): CrudHttpError {
  return new CrudHttpError(404, { error: translate('cart.admin.errors.cartNotFound', 'Cart not found.') })
}

/**
 * Auth, tenant and organization scope of a hand-written admin cart route (§10.2). An empty
 * organization list answers the uniform `404`.
 */
export async function resolveAdminCartAccess(
  request: Request,
  container: AwilixContainer,
  translate: TranslateWithFallbackFn,
): Promise<AdminCartAccess> {
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub) {
    throw new CrudHttpError(401, { error: translate('api.errors.unauthorized', 'Unauthorized') })
  }
  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    throw new CrudHttpError(400, { error: translate('cart.admin.errors.tenantRequired', 'Tenant context is required.') })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request }).catch(() => null)
  const organizationIds = organizationIdsFromCartScope(scope, scope?.selectedId ?? auth.orgId ?? null)
  if (Array.isArray(organizationIds) && organizationIds.length === 0) throw adminCartNotFound(translate)
  return { auth: { ...auth, tenantId }, scope, organizationIds }
}

/** One cart of the caller's tenant and visible organizations, of the given kind, or any kind. */
export async function findAdminCart(
  em: EntityManager,
  access: AdminCartAccess,
  cartId: string,
  kind?: CartKind,
): Promise<Cart | null> {
  const where: Record<string, unknown> = { id: cartId, tenantId: access.auth.tenantId }
  if (kind) where.kind = kind
  if (access.organizationIds) where.organizationId = { $in: access.organizationIds }
  return findOneWithDecryption(em, Cart, where as FilterQuery<Cart>, {}, { tenantId: access.auth.tenantId })
}

/** `403` unless the caller holds `cart.proposals.view` in the cart's organization (wildcard-aware). */
export async function assertProposalsViewGranted(
  container: AwilixContainer,
  access: AdminCartAccess,
  organizationId: string,
  translate: TranslateWithFallbackFn,
): Promise<void> {
  const rbac = tryResolve<RbacService>(container, 'rbacService')
  const granted =
    !!rbac &&
    (await rbac.userHasAllFeatures(access.auth.sub, [CART_PROPOSALS_VIEW_FEATURE], {
      tenantId: access.auth.tenantId,
      organizationId,
    }))
  if (granted) return
  throw new CrudHttpError(403, {
    error: translate('cart.admin.errors.proposalsViewRequired', 'Viewing proposal carts requires the proposal view permission.'),
  })
}
