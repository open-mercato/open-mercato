import { defineDataset } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Reports datasets exposed by the customers module.
 *
 * The customers module stores people and companies in a single
 * `customer_entities` table with a `kind` discriminator. Reports can
 * filter on `kind` to scope a report to people only or companies only.
 *
 * Email and phone are gated by `customers.view_pii` so that users without
 * that feature cannot project, filter, group, sort or aggregate over them.
 */
export const datasets = [
  defineDataset({
    id: 'customers.entities',
    moduleId: 'customers',
    labelKey: 'customers.reports.datasets.entities.label',
    descriptionKey: 'customers.reports.datasets.entities.description',
    entityType: 'customers:customer_entity',
    requiredFeatures: ['customers.people.view', 'customers.companies.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    relations: [
      {
        id: 'company_deals',
        dataset: 'customers.deals',
        labelKey: 'customers.reports.relations.company_deals',
        on: { local: 'id', remote: 'id' },
        through: { table: 'customer_deal_companies', local: 'company_entity_id', remote: 'deal_id' },
      },
      {
        id: 'person_deals',
        dataset: 'customers.deals',
        labelKey: 'customers.reports.relations.person_deals',
        on: { local: 'id', remote: 'id' },
        through: { table: 'customer_deal_people', local: 'person_entity_id', remote: 'deal_id' },
      },
      { id: 'activities', dataset: 'customers.activities', labelKey: 'customers.reports.relations.activities', on: { local: 'id', remote: 'entity_id' } },
    ],
    fields: [
      { key: 'id', labelKey: 'customers.fields.id', kind: 'id' },
      { key: 'kind', labelKey: 'customers.fields.kind', kind: 'enum', options: ['person', 'company'] },
      { key: 'display_name', labelKey: 'customers.fields.display_name', kind: 'text', aggregations: ['count', 'count_distinct'] },
      { key: 'status', labelKey: 'customers.fields.status', kind: 'enum', labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'status' } } },
      { key: 'lifecycle_stage', labelKey: 'customers.fields.lifecycle_stage', kind: 'enum', labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'lifecycle_stage' } } },
      { key: 'source', labelKey: 'customers.fields.source', kind: 'enum', labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'source' } } },
      { key: 'primary_email', labelKey: 'customers.fields.primary_email', kind: 'text' },
      { key: 'primary_phone', labelKey: 'customers.fields.primary_phone', kind: 'text' },
      { key: 'owner_user_id', labelKey: 'customers.fields.owner_user_id', kind: 'fk', labelSource: { entityType: 'auth:user', valueField: 'id', labelField: 'name', fallbackLabelField: 'email' } },
      { key: 'is_active', labelKey: 'customers.fields.is_active', kind: 'boolean' },
      {
        key: 'next_interaction_at',
        labelKey: 'customers.fields.next_interaction_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'created_at',
        labelKey: 'customers.fields.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'updated_at',
        labelKey: 'customers.fields.updated_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    fieldAcl: {
      primary_email: ['customers.view_pii'],
      primary_phone: ['customers.view_pii'],
    },
    defaultSort: [{ field: 'created_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),

  /**
   * Deals — sales pipeline opportunities. `title` is encrypted at rest
   * (customers/encryption.ts); the QueryEngine decrypts it on the way out.
   */
  defineDataset({
    id: 'customers.deals',
    recordHref: '/backend/customers/deals/{id}',
    moduleId: 'customers',
    labelKey: 'customers.reports.datasets.deals.label',
    descriptionKey: 'customers.reports.datasets.deals.description',
    entityType: 'customers:customer_deal',
    requiredFeatures: ['customers.deals.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'customers.reports.fields.deal.id', kind: 'id' },
      { key: 'title', labelKey: 'customers.reports.fields.deal.title', kind: 'text', aggregations: ['count', 'count_distinct'] },
      // Deal statuses come from the tenant's `deal-statuses` dictionary
      // (defaults: open, closed, win, lost, in_progress), so no static options:
      // pickers read the distinct values and results show the dictionary labels.
      { key: 'status', labelKey: 'customers.reports.fields.deal.status', kind: 'enum', labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'deal_status' } } },
      // Stages group in pipeline order: each deal's stage id ranks it by the stage position.
      {
        key: 'pipeline_stage',
        labelKey: 'customers.reports.fields.deal.pipeline_stage',
        kind: 'enum',
        labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'pipeline_stage' } },
        orderSource: { kind: 'foreignKey', field: 'pipeline_stage_id', entityType: 'customers:customer_pipeline_stage', orderField: 'position' },
      },
      { key: 'pipeline_id', labelKey: 'customers.reports.fields.deal.pipeline_id', kind: 'fk' },
      { key: 'pipeline_stage_id', labelKey: 'customers.reports.fields.deal.pipeline_stage_id', kind: 'fk' },
      {
        key: 'value_amount',
        labelKey: 'customers.reports.fields.deal.value_amount',
        kind: 'money',
        currencyField: 'value_currency',
        aggregations: ['sum', 'avg', 'min', 'max', 'count'],
      },
      { key: 'value_currency', labelKey: 'customers.reports.fields.deal.value_currency', kind: 'enum' },
      {
        key: 'probability',
        labelKey: 'customers.reports.fields.deal.probability',
        kind: 'integer',
        aggregations: ['avg', 'min', 'max'],
      },
      {
        key: 'expected_close_at',
        labelKey: 'customers.reports.fields.deal.expected_close_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      { key: 'owner_user_id', labelKey: 'customers.reports.fields.deal.owner_user_id', kind: 'fk', labelSource: { entityType: 'auth:user', valueField: 'id', labelField: 'name', fallbackLabelField: 'email' } },
      { key: 'source', labelKey: 'customers.reports.fields.deal.source', kind: 'enum', labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'source' } } },
      {
        key: 'closure_outcome',
        labelKey: 'customers.reports.fields.deal.closure_outcome',
        kind: 'enum',
        options: ['won', 'lost'],
      },
      { key: 'loss_reason_id', labelKey: 'customers.reports.fields.deal.loss_reason_id', kind: 'fk' },
      {
        key: 'created_at',
        labelKey: 'customers.reports.fields.deal.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'updated_at',
        labelKey: 'customers.reports.fields.deal.updated_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'created_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'customers.activities',
    moduleId: 'customers',
    labelKey: 'customers.reports.datasets.activities.label',
    descriptionKey: 'customers.reports.datasets.activities.description',
    entityType: 'customers:customer_activity',
    joins: [
      { id: 'entity', labelKey: 'customers.reports.joins.entity', dataset: 'customers.entities', on: { local: 'entity_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'display_name' },
      { id: 'deal', labelKey: 'customers.reports.joins.deal', dataset: 'customers.deals', on: { local: 'deal_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'title' },
    ],
    requiredFeatures: ['customers.activities.view'],
    fields: [
      { key: 'id', labelKey: 'customers.reports.fields.activity.id', kind: 'id' },
      { key: 'entity_id', labelKey: 'customers.reports.fields.activity.entity_id', kind: 'fk', joinTo: 'entity' },
      { key: 'deal_id', labelKey: 'customers.reports.fields.activity.deal_id', kind: 'fk', joinTo: 'deal' },
      { key: 'activity_type', labelKey: 'customers.reports.fields.activity.activity_type', kind: 'enum', labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'activity_type' } } },
      {
        key: 'subject',
        labelKey: 'customers.reports.fields.activity.subject',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      { key: 'author_user_id', labelKey: 'customers.reports.fields.activity.author_user_id', kind: 'fk' },
      {
        key: 'occurred_at',
        labelKey: 'customers.reports.fields.activity.occurred_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'created_at',
        labelKey: 'customers.reports.fields.activity.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'updated_at',
        labelKey: 'customers.reports.fields.activity.updated_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'occurred_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),
]

export default datasets
