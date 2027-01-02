import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { EcommerceStore } from '../data/entities'
import {
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
  type ScopeTranslateFn,
} from './authorizedOrgScope'

export const BRANDING_MANAGE_FEATURE = 'ecommerce.branding.manage'

export const storeIdParamSchema = z.string().uuid()

export type BrandingRouteContext = {
  container: AwilixContainer
  auth: AuthContext & { tenantId: string; orgId: string }
  tenantId: string
  organizationId: string
  commandCtx: CommandRuntimeContext
}

async function loadScopeTranslate(): Promise<ScopeTranslateFn> {
  try {
    const { translate } = await resolveTranslations()
    return (key, fallback) => translate(key, fallback)
  } catch {
    return (key, fallback) => fallback ?? key
  }
}

export async function resolveBrandingRouteContext(request: Request): Promise<BrandingRouteContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  const translate = await loadScopeTranslate()
  if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
    throw new CrudHttpError(401, {
      error: translate('ecommerce.errors.unauthorized', 'Sign in to continue.'),
    })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request,
    translate,
  })
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: resolved.scopedAuth,
    organizationScope: resolved.organizationScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.organizationIds,
    request,
  }
  return {
    container,
    auth: resolved.scopedAuth,
    tenantId: resolved.tenantId,
    organizationId: resolved.organizationId,
    commandCtx,
  }
}

export async function resolveGrantedFeatures(context: BrandingRouteContext): Promise<string[]> {
  const declared = context.auth.features
  const fallback = Array.isArray(declared) ? declared.filter((value): value is string => typeof value === 'string') : []
  try {
    const rbac = context.container.resolve('rbacService') as
      | {
          getGrantedFeatures?: (
            userId: string,
            scope: { tenantId: string | null; organizationId: string | null },
          ) => Promise<string[]>
        }
      | undefined
    if (rbac?.getGrantedFeatures && context.auth.sub) {
      return await rbac.getGrantedFeatures(context.auth.sub, {
        tenantId: context.tenantId,
        organizationId: context.organizationId,
      })
    }
  } catch {
    return fallback
  }
  return fallback
}

export async function requireScopedStore(context: BrandingRouteContext, storeId: string): Promise<EcommerceStore> {
  const em = (context.container.resolve('em') as EntityManager).fork()
  const store = await findOneWithDecryption(
    em,
    EcommerceStore,
    { id: storeId, tenantId: context.tenantId, organizationId: context.organizationId, deletedAt: null },
    undefined,
    { tenantId: context.tenantId, organizationId: context.organizationId },
  )
  if (store) return store
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(404, {
    error: translate('ecommerce.errors.storeNotFound', 'The selected store does not exist in this organization.'),
  })
}
