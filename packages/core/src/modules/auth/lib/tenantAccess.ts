import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('auth').child({ component: 'tenant-access' })

type TenantGuardCtx = {
  auth: {
    sub?: string | null
    tenantId?: string | null
    orgId?: string | null
    actorTenantId?: string | null
    actorOrgId?: string | null
    roles?: string[]
    isSuperAdmin?: boolean
  } | null
  container: { resolve<T = unknown>(name: string): T }
}

const SUPER_ADMIN_SYMBOL = Symbol.for('auth.tenantGuard.isSuperAdmin')

export function normalizeTenantId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  return null
}

export async function resolveIsSuperAdmin(ctx: TenantGuardCtx): Promise<boolean> {
  const cacheStore = ctx as { [SUPER_ADMIN_SYMBOL]?: boolean }
  const cached = cacheStore[SUPER_ADMIN_SYMBOL]
  if (typeof cached === 'boolean') return cached
  const auth = ctx.auth
  if (!auth?.sub) {
    cacheStore[SUPER_ADMIN_SYMBOL] = false
    return false
  }
  try {
    const rbac = (ctx.container.resolve('rbacService') as RbacService)
    const tenantId = auth.actorTenantId !== undefined
      ? (normalizeTenantId(auth.actorTenantId) ?? null)
      : (normalizeTenantId(auth.tenantId) ?? null)
    const organizationId = auth.actorOrgId !== undefined
      ? (normalizeTenantId(auth.actorOrgId) ?? null)
      : (normalizeTenantId(auth.orgId) ?? null)
    const acl = await rbac.loadAcl(auth.sub, {
      tenantId,
      organizationId,
    })
    const value = acl?.isSuperAdmin === true
    cacheStore[SUPER_ADMIN_SYMBOL] = value
    return value
  } catch (error) {
    logger.error('Failed to resolve rbac', { err: error })
    cacheStore[SUPER_ADMIN_SYMBOL] = false
    return false
  }
}

export async function enforceTenantSelection(ctx: TenantGuardCtx, requested: unknown): Promise<string | null> {
  const normalized = normalizeTenantId(requested)
  const actorTenant = ctx.auth?.actorTenantId !== undefined
    ? (normalizeTenantId(ctx.auth.actorTenantId) ?? null)
    : (normalizeTenantId(ctx.auth?.tenantId ?? null) ?? null)
  const isSuperAdmin = await resolveIsSuperAdmin(ctx)

  if (isSuperAdmin) {
    if (normalized === undefined) return actorTenant
    return normalized ?? null
  }

  if (!actorTenant) {
    if (normalized && normalized !== null) {
      throw forbidden('Not authorized to target this tenant.')
    }
    return actorTenant
  }

  if (normalized === undefined) return actorTenant
  if (normalized === actorTenant) return actorTenant
  throw forbidden('Not authorized to target this tenant.')
}

export async function requireSuperAdmin(ctx: TenantGuardCtx): Promise<void> {
  const isSuperAdmin = await resolveIsSuperAdmin(ctx)
  if (!isSuperAdmin) {
    throw forbidden('Forbidden')
  }
}

