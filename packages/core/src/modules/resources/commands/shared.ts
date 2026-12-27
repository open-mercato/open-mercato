import { AsyncLocalStorage } from 'node:async_hooks'
import { CrudHttpError, forbidden, isCrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureSameScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { normalizeAuthorUserId, requireId } from '@open-mercato/shared/lib/commands/helpers'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getDatabaseRequest } from '@open-mercato/shared/lib/db/request'
import { getRequestScopeContainer, getRequestScopeSlot } from '@open-mercato/shared/lib/di/request-scope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { z } from 'zod'
import type { EntityClass, EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ResourcesResource } from '../data/entities'

export { ensureOrganizationScope, ensureTenantScope, extractUndoPayload }

type ResourceScope = { tenantId: string; organizationId: string }

export async function requireResourceRecordId(input: unknown): Promise<string> {
  try {
    const id = z.string().uuid().safeParse(requireId(input))
    if (id.success) return id.data
  } catch (error) {
    if (!isCrudHttpError(error) || error.status !== 400) throw error
  }
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, { error: translate('errors.invalid_input', 'Invalid input') })
}

async function resourceForbidden() {
  const { translate } = await resolveTranslations()
  return forbidden(translate('api.errors.forbidden', 'Forbidden'))
}

export async function ensureResourceScope(ctx: CommandRuntimeContext, target: ResourceScope): Promise<ResourceScope> {
  try {
    ensureTenantScope(ctx, target.tenantId)
    ensureOrganizationScope(ctx, target.organizationId)
  } catch (error) {
    if (!isCrudHttpError(error) || error.status !== 403) throw error
    throw await resourceForbidden()
  }
  const { tenantId, organizationId } = target
  const filter = ctx.organizationScope ? ctx.organizationScope.filterIds : ctx.organizationIds
  if (!tenantId || !organizationId || ctx.organizationScope?.selectionRejected
    || (ctx.organizationScope?.tenantId && ctx.organizationScope.tenantId !== tenantId)
    || (ctx.tenantId && ctx.tenantId !== tenantId)
    || (ctx.auth?.tenantId && ctx.auth.tenantId !== tenantId)
    || (filter && !filter.includes(organizationId))
    || (ctx.organizationScope?.allowedIds && !ctx.organizationScope.allowedIds.includes(organizationId))
    || (ctx.organizationScope?.selectedId && ctx.organizationScope.selectedId !== organizationId)
    || (ctx.selectedOrganizationId && ctx.selectedOrganizationId !== organizationId)) {
    throw await resourceForbidden()
  }
  return { tenantId, organizationId }
}

export async function findResourceRecord<TEntity extends ResourceScope>(
  em: EntityManager,
  entity: EntityClass<TEntity>,
  ctx: CommandRuntimeContext,
  id: string,
  options: { snapshot?: ResourceScope; live?: boolean } = {},
): Promise<TEntity | null> {
  const scope = ctx.organizationScope
  const tenantId = ctx.auth?.tenantId ?? scope?.tenantId ?? ctx.tenantId ?? (!ctx.auth ? options.snapshot?.tenantId : null)
  const selected = ctx.selectedOrganizationId ?? scope?.selectedId ?? null
  const filter = scope ? scope.filterIds : ctx.organizationIds
  const allowed = scope?.allowedIds
  const snapshot = options.snapshot && await ensureResourceScope(ctx, options.snapshot)
  if (!tenantId || scope?.selectionRejected || (scope?.tenantId && scope.tenantId !== tenantId)) return null
  const organizationId = snapshot?.organizationId ?? selected
  if (organizationId && ((filter && !filter.includes(organizationId)) || (allowed && !allowed.includes(organizationId)))) return null
  const organizations = filter?.filter((org) => !allowed || allowed.includes(org)) ?? allowed
  const where = {
    id,
    tenantId,
    ...(organizationId ? { organizationId } : organizations ? { organizationId: { $in: organizations } } : {}),
    ...(options.live ? { deletedAt: null } : {}),
  }
  if (!organizationId && !organizations && !scope && !ctx.auth?.isSuperAdmin) return null
  const record = await findOneWithDecryption(em, entity, where as FilterQuery<TEntity>, undefined, { tenantId, organizationId })
  if (record) {
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    if (snapshot) ensureSameScope(record, snapshot.organizationId, snapshot.tenantId)
  }
  return record
}

const lookupScopeKey = Symbol.for('@open-mercato/resources.legacyLookupScope.v1')
type JobScope = { scope: ResourceScope; active: boolean }
const registry = globalThis as typeof globalThis & { [lookupScopeKey]?: AsyncLocalStorage<JobScope> }
const jobScopes = registry[lookupScopeKey] ??= new AsyncLocalStorage<JobScope>()

/** Bind a trusted worker or CLI invocation once, leaving legacy consumers unchanged. */
export async function runWithResourceLookupScope<T>(ctx: CommandRuntimeContext, run: () => T | Promise<T>): Promise<T> {
  if (getDatabaseRequest() || ctx.request || (ctx.auth ? !ctx.auth.sub || !ctx.auth.tenantId : !ctx.systemActor)) {
    throw await resourceForbidden()
  }
  const tenantId = ctx.auth?.tenantId ?? ctx.tenantId ?? ctx.organizationScope?.tenantId
  const organizationId = ctx.selectedOrganizationId ?? ctx.organizationScope?.selectedId ?? ctx.auth?.orgId
  if (!tenantId || !organizationId || (ctx.organizationIds && !ctx.organizationIds.includes(organizationId))) {
    throw await resourceForbidden()
  }
  const scope = await ensureResourceScope(ctx, { tenantId, organizationId })
  const job = { scope, active: true }
  try {
    return await jobScopes.run(job, run)
  } finally {
    // Detached tasks must not retain an expired worker's authorization.
    job.active = false
  }
}

async function requestResourceScope(request: Request): Promise<ResourceScope> {
  const container = getRequestScopeContainer() as CommandRuntimeContext['container'] | null
  if (!container) throw await resourceForbidden()
  const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
  const { resolveOrganizationScopeForRequest } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
  // Both readers reuse the dispatcher's trusted auth and feature-bound organization.
  const auth = await getAuthFromRequest(request)
  if (!auth?.tenantId || !auth.sub) throw await resourceForbidden()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
  const organizationId = resolveSingleOrganizationIdOrDeny(organizationScope, auth)
  if (!organizationId || organizationScope.tenantId !== auth.tenantId) throw await resourceForbidden()
  return ensureResourceScope({
    container, auth, organizationScope, selectedOrganizationId: organizationId,
    organizationIds: organizationScope.filterIds, request,
  }, { tenantId: auth.tenantId, organizationId })
}

/**
 * @deprecated Use requireResourceInScope with a verified tenant and organization.
 * The legacy form uses the dispatcher or trusted job scope. earliest-removal=0.14.0
 */
export async function requireResource(
  em: EntityManager,
  resourceId: string,
  message?: string,
): Promise<ResourcesResource> {
  const request = getDatabaseRequest()
  if (request) {
    const cache = getRequestScopeSlot(lookupScopeKey, () => new WeakMap<Request, Promise<ResourceScope>>())
    let pending = cache?.get(request)
    if (!pending) {
      pending = requestResourceScope(request)
      cache?.set(request, pending)
    }
    return requireResourceInScope(em, resourceId, await pending, message)
  }
  const job = jobScopes.getStore()
  if (!job?.active) throw await resourceForbidden()
  return requireResourceInScope(em, resourceId, job.scope, message)
}

export async function requireResourceInScope(
  em: EntityManager,
  resourceId: string,
  target: ResourceScope,
  message?: string,
): Promise<ResourcesResource> {
  if (!target?.tenantId || !target.organizationId) throw await resourceForbidden()
  const { tenantId, organizationId } = target
  const resource = await findOneWithDecryption(
    em, ResourcesResource, { id: resourceId, tenantId, organizationId, deletedAt: null },
    undefined, { tenantId, organizationId },
  )
  if (!resource || resource.deletedAt) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: message ?? translate('resources.messageObjects.notFound', 'Resource not found') })
  }
  ensureSameScope(resource, organizationId, tenantId)
  return resource
}

export async function flushTagChange(em: EntityManager, duplicateMessage: string) {
  try {
    await em.flush()
  } catch (error) {
    if (isUniqueViolation(error)) throw new CrudHttpError(409, { error: duplicateMessage })
    throw error
  }
}

export async function resolveResourceAuthorUserId(
  em: EntityManager,
  explicitAuthorUserId: string | undefined | null,
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
): Promise<string | null> {
  const normalizedAuthor = normalizeAuthorUserId(explicitAuthorUserId, ctx.auth)
  const fallbackAuthor = normalizeAuthorUserId(null, ctx.auth)
  const isExplicitSuperAdminAuthor =
    Boolean(explicitAuthorUserId) &&
    normalizedAuthor === explicitAuthorUserId &&
    ctx.auth?.isApiKey !== true &&
    (ctx.auth as { isSuperAdmin?: boolean } | null)?.isSuperAdmin === true

  if (!isExplicitSuperAdminAuthor || !normalizedAuthor) return normalizedAuthor

  const author = await findOneWithDecryption(
    em,
    User,
    {
      id: normalizedAuthor,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )

  return author ? normalizedAuthor : fallbackAuthor
}
