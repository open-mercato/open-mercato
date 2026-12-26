import type { OptimisticLockCurrentReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ScheduledJob } from '../data/entities.js'

const logger = createLogger('scheduler').child({ component: 'optimistic-lock' })

function normalizeScopeId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Scope-aware optimistic-lock reader for `scheduler.job`.
 *
 * The generic `makeCrudRoute` reader queries `{ id, tenantId, organizationId, deletedAt: null }`,
 * which misses both `scopeType: 'tenant'` rows (`organization_id IS NULL`) when the caller has a
 * selected organization and `scopeType: 'system'` rows (`tenant_id IS NULL`), silently failing
 * open to `{ ok: true }`.
 *
 * This reader loads the non-deleted row by `id` and enforces scope visibility across all three
 * schedule scopes (`organization`, `tenant`, `system`) before returning `updatedAt.toISOString()`.
 */
export const readScheduledJobOptimisticLockUpdatedAt: OptimisticLockCurrentReader = async (
  em,
  { resourceKind, resourceId, tenantId, organizationId },
) => {
  try {
    const actorTenantId = normalizeScopeId(tenantId)
    const actorOrganizationId = normalizeScopeId(organizationId)
    const row = await em.findOne(
      ScheduledJob,
      {
        id: resourceId, deletedAt: null,
        $or: [
          { scopeType: 'system', tenantId: null, organizationId: null },
          ...(actorTenantId ? [
            { scopeType: 'tenant' as const, tenantId: actorTenantId, organizationId: null },
            { scopeType: 'organization' as const, tenantId: actorTenantId, organizationId: actorOrganizationId ?? { $ne: null } },
          ] : []),
        ],
      },
      { fields: ['id', 'scopeType', 'tenantId', 'organizationId', 'updatedAt'] },
    )
    if (!row) return null
    const updatedAt = row.updatedAt
    if (updatedAt instanceof Date) return updatedAt.toISOString()
    return null
  } catch (err) {
    reportTelemetryError(err, { module: 'scheduler', code: 'scheduler.optimistic_lock_read_failed' })
    logger.error('Failed to read scheduled job updatedAt for optimistic locking', {
      resourceKind,
      resourceId,
      err,
    })
    return null
  }
}
