import type { EntityManager } from '@mikro-orm/postgresql'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findScopedCustomerCommandTarget } from '../../commands/shared'
import { CustomerEntity } from '../../data/entities'

export function bindCompanyMutationScope(ctx: CrudCtx, organizationId: string) {
  const scope = ctx.organizationScope
  if (scope?.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return
  ctx.selectedOrganizationId = organizationId
  ctx.organizationIds = [organizationId]
  if (scope) {
    ctx.organizationScope = { ...scope, selectedId: organizationId, filterIds: ctx.organizationIds }
  }
}

export async function bindExistingCompanyScope(ctx: CrudCtx, id: string, missing: string) {
  const tenantId = ctx.auth?.tenantId
  const scoped = ctx.organizationScope ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId
  if (!tenantId || (!scoped && !ctx.auth?.isSuperAdmin) ||
    ctx.organizationScope?.selectionRejected || isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) {
    throw notFound(missing)
  }
  const owner = await findScopedCustomerCommandTarget(ctx.container.resolve<EntityManager>('em'), CustomerEntity, {
    id, tenantId, kind: 'company', deletedAt: null,
  }, { fields: ['id', 'organizationId'] }, ctx)
  if (!owner) throw notFound(missing)
  bindCompanyMutationScope(ctx, owner.organizationId)
}
