import {
  defineCommandBinding,
  defineDimension,
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  defineRoute,
  type AccessScopeDeclarations,
} from '../lib/declarations'

export const SALES_PIPELINE_DIMENSION = 'sales_pipeline'

const DEAL = 'customers:customer_deal'
const DEAL_CHILDREN: ReadonlyArray<{
  entityId: string
  recordFeatures?: { read: string; write: string }
}> = [
  { entityId: 'customers:customer_comment', recordFeatures: { read: 'customers.activities.view', write: 'customers.activities.manage' } },
  { entityId: 'customers:customer_activity', recordFeatures: { read: 'customers.activities.view', write: 'customers.activities.manage' } },
  { entityId: 'customers:customer_interaction', recordFeatures: { read: 'customers.interactions.view', write: 'customers.interactions.manage' } },
  { entityId: 'customers:customer_deal_line_item' },
]

function readTodoLinkId(input: unknown): string | null {
  if (!input || typeof input !== 'object' || !('linkId' in input)) return null
  return typeof input.linkId === 'string' ? input.linkId : null
}

export const accessScopes: AccessScopeDeclarations = {
  requiredModules: ['customers'],
  dimensions: [
    defineDimension({
      code: SALES_PIPELINE_DIMENSION,
      labelKey: 'access_scopes.dimensions.builtIn.salesPipeline',
      valueSource: { kind: 'entity', entityId: 'customers:customer_pipeline', labelField: 'name' },
    }),
  ],
  bindings: [
    defineRestrictionBinding({
      entityId: DEAL,
      dimension: SALES_PIPELINE_DIMENSION,
      column: 'pipeline_id',
      derive: [{ input: 'pipeline_stage_id', lookup: { entityId: 'customers:customer_pipeline_stage', column: 'pipeline_id' } }],
    }),
    defineRelationshipBinding({
      entityId: DEAL,
      owner: ['owner_user_id'],
      team: { kind: 'owner_team' },
      hierarchy: true,
      sharing: true,
      broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
      recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
    }),
    ...DEAL_CHILDREN.map(({ entityId, recordFeatures }) => defineParentBinding({
      entityId,
      parent: { entityId: DEAL, column: 'deal_id' },
      ...(recordFeatures ? { recordFeatures } : {}),
    })),
  ],
  routes: [
    defineRoute({ entityId: DEAL, path: '/api/customers/deals/[id]', idParam: 'id' }),
    defineRoute({ entityId: 'customers:customer_interaction', path: '/api/customers/interactions/[id]/visibility', idParam: 'id' }),
  ],
  commands: [
    defineCommandBinding({
      entityId: DEAL,
      commandIds: ['customers.deals.create', 'customers.deals.update', 'customers.deals.delete', 'customers.deals.reopen'],
    }),
    defineCommandBinding({
      entityId: 'customers:customer_comment',
      commandIds: ['customers.comments.create', 'customers.comments.update', 'customers.comments.delete'],
    }),
    defineCommandBinding({
      entityId: 'customers:customer_activity',
      commandIds: ['customers.activities.create', 'customers.activities.update', 'customers.activities.delete'],
    }),
    defineCommandBinding({
      entityId: 'customers:customer_interaction',
      commandIds: [
        'customers.interactions.create',
        'customers.interactions.update',
        'customers.interactions.delete',
        'customers.interactions.complete',
        'customers.interactions.cancel',
      ],
    }),
    defineCommandBinding({
      entityId: 'customers:customer_interaction',
      commandIds: ['customers.todos.unlink'],
      action: 'delete',
      recordId: readTodoLinkId,
    }),
    defineCommandBinding({
      entityId: 'customers:customer_deal_line_item',
      commandIds: ['customers.deal_line_items.create', 'customers.deal_line_items.update', 'customers.deal_line_items.delete'],
    }),
  ],
}

export default accessScopes
