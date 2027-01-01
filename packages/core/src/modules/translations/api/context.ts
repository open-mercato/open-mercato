import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import {
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
  resolveAuthorizedTenantWideScope,
  type ScopeTranslateFn,
} from '../lib/authorizedOrgScope'

export type TranslationsRouteContext = {
  container: AwilixContainer
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  em: EntityManager
  db: Kysely<any>
  organizationId: string | null
  tenantId: string
  commandCtx: CommandRuntimeContext
}

export type SingleOrgTranslationsRouteContext = Omit<TranslationsRouteContext, 'organizationId'> & {
  organizationId: string
}

export type ResolveTranslationsRouteContextOptions = {
  allowAllOrganizations?: boolean
}

export function resolveTranslationsActorId(auth: TranslationsRouteContext['auth']): string {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

async function loadScopeTranslate(): Promise<ScopeTranslateFn> {
  try {
    const { translate } = await resolveTranslations()
    return translate
  } catch {
    return (_key, fallback) => fallback ?? _key
  }
}

export async function resolveTranslationsRouteContext(
  req: Request,
  options?: { allowAllOrganizations?: false },
): Promise<SingleOrgTranslationsRouteContext>
export async function resolveTranslationsRouteContext(
  req: Request,
  options: { allowAllOrganizations: true },
): Promise<TranslationsRouteContext>
export async function resolveTranslationsRouteContext(
  req: Request,
  options?: ResolveTranslationsRouteContextOptions,
): Promise<TranslationsRouteContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const translate = await loadScopeTranslate()
  const resolved = options?.allowAllOrganizations === true
    ? resolveAuthorizedTenantWideScope({ scope, auth, request: req, translate })
    : await resolveAuthorizedSingleOrgScope({ container, scope, auth, request: req, translate })

  const em = container.resolve('em') as EntityManager
  const db = em.getKysely<any>()

  const commandCtx: CommandRuntimeContext = {
    container,
    auth: resolved.scopedAuth,
    organizationScope: resolved.organizationScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.organizationIds,
    request: req,
  }

  return {
    container,
    auth: resolved.scopedAuth,
    em,
    db,
    organizationId: resolved.organizationId,
    tenantId: resolved.tenantId,
    commandCtx,
  }
}

export async function requireTranslationFeatures(
  context: TranslationsRouteContext,
  requiredFeatures: string[],
): Promise<void> {
  if (!requiredFeatures.length) return
  const subject = normalizeScopeId(context.auth.sub)
  if (!subject) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  const rbacService = context.container.resolve('rbacService') as {
    userHasAllFeatures(
      userId: string,
      required: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ): Promise<boolean>
    resolveFeatureOrganizationAccess?: (
      userId: string,
      required: readonly string[],
      scope: { tenantId: string | null },
    ) => Promise<{ unrestricted: boolean }>
  }
  if (context.organizationId === null) {
    if (typeof rbacService.resolveFeatureOrganizationAccess !== 'function') {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    const access = await rbacService.resolveFeatureOrganizationAccess(subject, requiredFeatures, {
      tenantId: context.tenantId,
    })
    if (access?.unrestricted !== true) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    return
  }
  const hasFeatures = await rbacService.userHasAllFeatures(subject, requiredFeatures, {
    tenantId: context.tenantId,
    organizationId: context.organizationId,
  })
  if (!hasFeatures) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
}
