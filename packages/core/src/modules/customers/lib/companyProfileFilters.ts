import { sql } from 'kysely'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { validateQueryFieldAccess } from '@open-mercato/shared/lib/query/field-access'
import { E } from '#generated/entities.ids.generated'

export const PROFILE_PRESENCE_ALIAS = 'company_profile_presence'

type ProfileAlias = 'company_profile' | 'company_hierarchy' | typeof PROFILE_PRESENCE_ALIAS

function profileOwner(alias: ProfileAlias) {
  return sql<string>`(
    select owner.organization_id from customer_entities as owner
    where owner.id = ${sql.ref(`${alias}.entity_id`)}
      and owner.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
      and owner.kind = 'company' and owner.deleted_at is null
  )`
}

function isFilter(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function scopeCompanyProfileFilters(
  original: Record<string, unknown>,
  ctx: CrudCtx,
  requiredFeatures: readonly string[],
): Promise<Record<string, unknown>> {
  const profileConditions: Record<string, unknown>[] = []
  let movedPresenceRule = false
  function scope(filters: Record<string, unknown>): Record<string, unknown> {
    const scoped = { ...filters }
    for (const [field, condition] of Object.entries(filters)) {
      if ((field === '$and' || field === '$or') && Array.isArray(condition)) {
        scoped[field] = condition.map((part) => isFilter(part) ? scope(part) : part)
        continue
      }
      const hierarchy = field === 'company_hierarchy.parent_company_id'
      if (!hierarchy && !field.startsWith('company_profile.')) continue
      const column = field.slice(field.indexOf('.') + 1)
      profileConditions.push({ [column]: condition })
      let alias: ProfileAlias = hierarchy ? 'company_hierarchy' : 'company_profile'
      if (isFilter(condition) && condition.$exists === false) {
        movedPresenceRule = true
        alias = PROFILE_PRESENCE_ALIAS
        delete scoped[field]
        scoped[`${alias}.entity_id`] = condition
      }
      if (ctx.organizationIds?.length !== 1) scoped[`${alias}.organization_id`] = { $eq: profileOwner(alias) }
    }
    return scoped
  }
  const filters = scope(original)
  if (profileConditions.length) {
    const { access, subject } = resolveRouteRecordReadGuard(ctx.container, {
      request: ctx.request, auth: ctx.auth, requiredFeatures, effectiveOrganizationId: ctx.selectedOrganizationId,
    })
    await validateQueryFieldAccess(access.fieldHook, E.customers.customer_company_profile, {
      filters: { $and: profileConditions }, accessSubject: subject ?? undefined,
    })
    if (movedPresenceRule) {
      await validateQueryFieldAccess(access.fieldHook, E.customers.customer_entity, {
        filters: original, accessSubject: subject ?? undefined,
      })
    }
  }
  return filters
}
