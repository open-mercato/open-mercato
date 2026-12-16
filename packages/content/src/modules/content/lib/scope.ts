import type { EntityManager } from '@mikro-orm/postgresql'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type ResolvableContainer } from './tryResolve'

type RbacServiceLike = {
  loadAcl(
    userId: string,
    opts: { tenantId: string | null; organizationId: string | null },
  ): Promise<{ isSuperAdmin?: boolean } | null>
}

export type ContentAuthLike = {
  sub?: string | null
  tenantId?: string | null
  orgId?: string | null
  isSuperAdmin?: boolean
  roles?: string[]
}

export type ResolvedContentActorScope = {
  /** Target tenant scope for document reads/writes; `null` means instance scope. */
  tenantId: string | null
  /** True when the caller is a verified superadmin. */
  isSuperAdmin: boolean
  /** True when the resolved document scope is instance scope (`tenant_id IS NULL`). */
  isInstanceScope: boolean
  /** True when the caller may manage operator-only public access settings and domain bindings. */
  canManagePublicAccess: boolean
}

export async function resolveIsSuperAdminActor(
  container: ResolvableContainer,
  auth: ContentAuthLike | null | undefined,
): Promise<boolean> {
  if (!auth?.sub) return false
  if (auth.isSuperAdmin === true) return true
  const rbac = tryResolve<RbacServiceLike>(container, 'rbacService')
  if (!rbac || typeof rbac.loadAcl !== 'function') return false
  try {
    const acl = await rbac.loadAcl(auth.sub, {
      tenantId: auth.tenantId ?? null,
      organizationId: auth.orgId ?? null,
    })
    return acl?.isSuperAdmin === true
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'content.legal_documents.acl_read_failed' })
    return false
  }
}

export async function resolveContentActorScope(
  container: ResolvableContainer,
  auth: ContentAuthLike | null | undefined,
  options?: { requestedScope?: 'tenant' | 'instance' | null },
): Promise<ResolvedContentActorScope> {
  if (!auth) {
    throw new CrudHttpError(401, { error: 'content.legalDocuments.errors.unauthorized' })
  }
  const isSuperAdmin = await resolveIsSuperAdminActor(container, auth)
  const rawTenantId = typeof auth.tenantId === 'string' && auth.tenantId.trim().length > 0
    ? auth.tenantId.trim()
    : null

  if (!isSuperAdmin && !rawTenantId) {
    throw forbidden('content.legalDocuments.errors.tenantRequired')
  }

  if (options?.requestedScope === 'instance') {
    if (!isSuperAdmin) {
      throw forbidden('content.legalDocuments.errors.instanceScopeForbidden')
    }
    return {
      tenantId: null,
      isSuperAdmin: true,
      isInstanceScope: true,
      canManagePublicAccess: true,
    }
  }

  const isInstanceScope = isSuperAdmin && rawTenantId === null
  return {
    tenantId: isInstanceScope ? null : rawTenantId,
    isSuperAdmin,
    isInstanceScope,
    canManagePublicAccess: isSuperAdmin,
  }
}

export async function requirePublicAccessOperator(
  container: ResolvableContainer,
  auth: ContentAuthLike | null | undefined,
): Promise<ResolvedContentActorScope> {
  const scope = await resolveContentActorScope(container, auth)
  if (!scope.canManagePublicAccess) {
    throw forbidden('content.legalDocuments.errors.operatorRequired')
  }
  return scope
}

export async function tenantExistsById(em: EntityManager, tenantId: string): Promise<boolean> {
  try {
    const conn = em.getConnection()
    const rows = await conn.execute<Array<{ id: string }>>(
      'select id from "tenants" where "id" = ? and "deleted_at" is null limit 1',
      [tenantId],
    )
    return Array.isArray(rows) && rows.length > 0
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'content.legal_documents.tenant_lookup_failed' })
    return false
  }
}
