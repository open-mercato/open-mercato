import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityName, FilterQuery } from '@mikro-orm/core'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  resolveCrudAuthorizedSingleOrgScope,
  type ScopeTranslateFn,
} from './authorizedOrgScope'

export type Translate = (key: string, fallback?: string) => string

export type EcommerceWriteScope = { tenantId: string; organizationId: string }

const keyOnlyTranslate: ScopeTranslateFn = (key) => key
const resolvedWriteScopeByCtx = new WeakMap<CrudCtx, EcommerceWriteScope>()

async function loadScopeTranslate(): Promise<ScopeTranslateFn> {
  try {
    const { translate } = await resolveTranslations()
    return (key, fallback) => translate(key, fallback)
  } catch {
    return (key, fallback) => fallback ?? key
  }
}

export function resolveWriteScope(ctx: CrudCtx): EcommerceWriteScope {
  const cached = resolvedWriteScopeByCtx.get(ctx)
  if (cached) return cached
  const resolved = resolveCrudAuthorizedSingleOrgScope({
    scope: ctx.organizationScope,
    auth: ctx.auth,
    request: ctx.request,
    translate: keyOnlyTranslate,
  })
  return { tenantId: resolved.tenantId, organizationId: resolved.organizationId }
}

export async function resolveWriteScopeAsync(ctx: CrudCtx): Promise<EcommerceWriteScope> {
  const translate = await loadScopeTranslate()
  const resolved = await resolveAuthorizedSingleOrgScope({
    container: ctx.container,
    scope: ctx.organizationScope,
    auth: ctx.auth,
    request: ctx.request,
    translate,
  })
  const scope: EcommerceWriteScope = { tenantId: resolved.tenantId, organizationId: resolved.organizationId }
  resolvedWriteScopeByCtx.set(ctx, scope)
  return scope
}

export function resolveScopeOrganizationId(ctx: CrudCtx): string | null {
  const resolved = resolveAuthorizedMultiOrgScope({
    scope: ctx.organizationScope,
    auth: ctx.auth,
    request: ctx.request,
    translate: keyOnlyTranslate,
  })
  return resolved.selectedOrganizationId
}

export function resolveScopeOrganizationFilter(
  ctx: CrudCtx,
): { $eq: string } | { $in: string[] } | null {
  const resolved = resolveAuthorizedMultiOrgScope({
    scope: ctx.organizationScope,
    auth: ctx.auth,
    request: ctx.request,
    translate: keyOnlyTranslate,
  })
  if (resolved.selectedOrganizationId) {
    return { $eq: resolved.selectedOrganizationId }
  }
  if (Array.isArray(resolved.organizationIds)) {
    return { $in: resolved.organizationIds }
  }
  return null
}

const recordIdSchema = z.string().uuid()

type ScopedRecord = { id: string; tenantId: string; organizationId: string; deletedAt?: Date | null }

/**
 * Writes, reference checks, enrichers and the branding routes all work in the single organization of
 * `resolveWriteScope`, while the CRUD factory also admits descendant organizations. Updates and
 * deletes are held to that organization too, so a parent selection cannot half-edit a child
 * organization's record; a record outside it answers the same 404 as a missing one.
 */
export async function assertRecordInWriteScope<T extends ScopedRecord>(
  ctx: CrudCtx,
  entityName: EntityName<T>,
  id: unknown,
  notFound: { key: string; fallback: string },
): Promise<void> {
  const { tenantId, organizationId } = await resolveWriteScopeAsync(ctx)
  if (typeof id !== 'string' || !recordIdSchema.safeParse(id).success) return
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const record = await findOneWithDecryption(
    em,
    entityName,
    { id, tenantId, deletedAt: null } as FilterQuery<T>,
    undefined,
    { tenantId, organizationId },
  )
  if (!record || record.organizationId === organizationId) return
  throw new CrudHttpError(404, { error: await translateEcommerceError(notFound.key, notFound.fallback) })
}

export function hasOwn(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

/**
 * A client-facing error message from the `ecommerce.errors.*` catalogue, falling back to `fallback`
 * when translations cannot be loaded (route catch blocks must still answer).
 */
export async function translateEcommerceError(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch {
    return fallback
  }
}

export const ECOMMERCE_INTERNAL_ERROR_KEY = 'ecommerce.errors.internal'
export const ECOMMERCE_INTERNAL_ERROR_FALLBACK = 'Something went wrong. Try again.'

export async function ecommerceInternalErrorBody(): Promise<{ error: string }> {
  return { error: await translateEcommerceError(ECOMMERCE_INTERNAL_ERROR_KEY, ECOMMERCE_INTERNAL_ERROR_FALLBACK) }
}

export function fieldError(status: number, fieldErrors: Record<string, string>): CrudHttpError {
  const [message] = Object.values(fieldErrors)
  return new CrudHttpError(status, { error: message, fieldErrors })
}
