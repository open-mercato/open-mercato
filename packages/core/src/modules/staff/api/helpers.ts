import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'

export { parseBooleanFlag } from '@open-mercato/shared/lib/boolean'
export { sanitizeSearchTerm } from '@open-mercato/shared/lib/query/sanitizeSearchTerm'

/** Keep enrichment predicates as narrow as the parent list, including All organizations. */
export function staffListScope(ctx: CrudCtx) {
  const tenantId = ctx.auth?.tenantId ?? ctx.organizationScope?.tenantId
  const organizationId = ctx.selectedOrganizationId ?? ctx.organizationScope?.selectedId ?? null
  const filter = ctx.organizationScope ? ctx.organizationScope.filterIds : ctx.organizationIds
  const allowed = ctx.organizationScope?.allowedIds
  const ids = filter?.filter((id) => !allowed || allowed.includes(id)) ?? allowed
  if (!tenantId || ctx.organizationScope?.selectionRejected
    || (ctx.organizationScope?.tenantId && ctx.organizationScope.tenantId !== tenantId)
    || (organizationId && ids && !ids.includes(organizationId))) throw forbidden()
  const where = {
    tenantId,
    deletedAt: null,
    ...(organizationId ? { organizationId } : ids ? { organizationId: { $in: ids } } : {}),
  }
  return { where, decryption: { tenantId, organizationId } }
}
