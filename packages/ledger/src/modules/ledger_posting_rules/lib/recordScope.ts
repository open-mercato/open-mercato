import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

export type RecordScopeFilter = {
  tenantId?: string
  organizationId?: string | { $in: string[] }
}

export function resolveRecordScopeFilter(
  ctx: CommandRuntimeContext,
  input: { tenantId?: string | null; organizationId?: string | null },
): RecordScopeFilter {
  const filter: RecordScopeFilter = {}
  const tenantId = ctx.auth?.tenantId ?? input.tenantId ?? null
  if (tenantId) filter.tenantId = tenantId
  if (ctx.selectedOrganizationId) {
    filter.organizationId = ctx.selectedOrganizationId
    return filter
  }
  if (ctx.auth?.isSuperAdmin === true) return filter
  const allowed = (ctx.organizationIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (allowed.length > 0) {
    filter.organizationId = { $in: allowed }
    return filter
  }
  const organizationId = ctx.auth?.orgId ?? input.organizationId ?? null
  if (organizationId) filter.organizationId = organizationId
  return filter
}
