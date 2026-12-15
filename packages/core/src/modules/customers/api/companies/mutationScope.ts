import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

export function bindCompanyMutationScope(ctx: CrudCtx, organizationId: string) {
  const scope = ctx.organizationScope
  if (scope?.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return
  ctx.selectedOrganizationId = organizationId
  ctx.organizationIds = [organizationId]
  if (scope) ctx.organizationScope = { ...scope, selectedId: organizationId, filterIds: ctx.organizationIds }
}
