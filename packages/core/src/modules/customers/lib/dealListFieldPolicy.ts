import type { EntityManager } from '@mikro-orm/core'
import {
  buildAdvancedFilterFieldResolver,
  isAdvancedFilterFieldParameter,
  readCustomFilterField,
  type CrudListFieldPolicy,
} from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { resolveCfDefIndexOrgCandidates } from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import { loadCustomFieldDefinitionIndex } from '@open-mercato/shared/lib/crud/custom-fields'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { E } from '#generated/entities.ids.generated'
import { CustomerDeal } from '../data/entities'

export const dealListFields = [
  'id',
  'title',
  'description',
  'status',
  'deal_type',
  'pipeline_stage',
  'pipeline_id',
  'pipeline_stage_id',
  'value_amount',
  'value_currency',
  'value_mode',
  'probability',
  'expected_close_at',
  'closed_at',
  'owner_user_id',
  'created_by_user_id',
  'source',
  'closure_outcome',
  'loss_reason_id',
  'loss_notes',
  'organization_id',
  'tenant_id',
  'created_at',
  'updated_at',
]

export const dealCalculatedValueFields = ['calculated_value_amount', 'calculated_value_currency_code']

export async function prepareDealListFieldPolicy(
  query: Record<string, unknown>,
  ctx: CrudCtx,
  em: EntityManager,
): Promise<CrudListFieldPolicy> {
  const fieldParams = Object.entries(query).filter(
    (entry): entry is [string, string] => isAdvancedFilterFieldParameter(entry[0]) && typeof entry[1] === 'string',
  )
  const hasCustomField = fieldParams.some(([, field]) => readCustomFilterField(field.trim()) !== null)
  const properties = hasCustomField ? em.getMetadata?.()?.find?.(CustomerDeal)?.properties : undefined
  const nativeFields = Object.entries(properties ?? {}).flatMap(([name, property]) => [name, ...(property.fieldNames ?? [])])
  const entityId = E.customers.customer_deal
  let registeredCustomFields: CrudListFieldPolicy['registeredCustomFields'] = hasCustomField ? {} : undefined
  if (nativeFields.length && ctx.auth?.tenantId) {
    const scopeIds = ctx.organizationScope ? ctx.organizationScope.filterIds : ctx.organizationIds
    const definitions = await loadCustomFieldDefinitionIndex({
      em,
      entityIds: entityId,
      tenantId: ctx.auth.tenantId,
      organizationIds: resolveCfDefIndexOrgCandidates(scopeIds, ctx.selectedOrganizationId),
      requestScope: ctx,
    })
    const keys = [...new Set([...definitions.values()].flatMap((summaries) => summaries.map(({ key }) => key)))]
    registeredCustomFields = { [entityId]: keys }
  }

  const resolveField = buildAdvancedFilterFieldResolver(dealListFields, undefined, {
    allowCustomFields: true,
    nativeFields,
    registeredCustomFields: registeredCustomFields?.[entityId],
  })
  for (const [param, field] of fieldParams) {
    const canonicalField = resolveField(field)
    if (canonicalField !== undefined) query[param] = canonicalField
  }
  return { allows: (field) => resolveField(field) !== undefined, registeredCustomFields }
}
