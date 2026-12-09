import type { AnalyticsLabelResolverConfig, AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'

const OWNER_LABEL_RESOLVER: AnalyticsLabelResolverConfig = {
  table: 'users',
  idColumn: 'id',
  labelColumn: 'name',
  fallbackLabelColumn: 'email',
  tenantScoped: true,
}

export const analyticsConfig: AnalyticsModuleConfig = {
  entities: [
    {
      entityId: 'customers:entities',
      requiredFeatures: ['customers.view'],
      entityConfig: {
        tableName: 'customer_entities',
        dateField: 'created_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        kind: { dbColumn: 'kind', type: 'text' },
        status: { dbColumn: 'status', type: 'text' },
        lifecycleStage: { dbColumn: 'lifecycle_stage', type: 'text' },
        createdAt: { dbColumn: 'created_at', type: 'timestamp' },
        displayName: { dbColumn: 'display_name', type: 'text', encrypted: true },
        ownerUserId: { dbColumn: 'owner_user_id', type: 'uuid' },
      },
      labelResolvers: {
        id: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
        ownerUserId: OWNER_LABEL_RESOLVER,
      },
      dateFields: [
        { field: 'createdAt', labelKey: 'customers.analytics.dates.createdAt', labelFallback: 'Created date' },
      ],
      filterFields: [
        { id: 'owner', field: 'ownerUserId', kind: 'user', dimension: 'owner', labelKey: 'customers.analytics.filters.owner', labelFallback: 'Owner' },
        { id: 'kind', field: 'kind', kind: 'option', labelKey: 'customers.analytics.filters.kind', labelFallback: 'Customer type' },
        { id: 'status', field: 'status', kind: 'option', labelKey: 'customers.analytics.filters.status', labelFallback: 'Customer status' },
        { id: 'lifecycleStage', field: 'lifecycleStage', kind: 'option', labelKey: 'customers.analytics.filters.lifecycleStage', labelFallback: 'Lifecycle stage' },
      ],
    },
    {
      entityId: 'customers:deals',
      requiredFeatures: ['customers.deals.view'],
      entityConfig: {
        tableName: 'customer_deals',
        dateField: 'created_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
        currencyField: 'valueCurrency',
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        valueAmount: { dbColumn: 'value_amount', type: 'numeric' },
        valueCurrency: { dbColumn: 'value_currency', type: 'text' },
        status: { dbColumn: 'status', type: 'text' },
        closureOutcome: { dbColumn: 'closure_outcome', type: 'text' },
        pipelineStage: { dbColumn: 'pipeline_stage', type: 'text' },
        probability: { dbColumn: 'probability', type: 'numeric' },
        createdAt: { dbColumn: 'created_at', type: 'timestamp' },
        expectedCloseAt: { dbColumn: 'expected_close_at', type: 'timestamp' },
        ownerUserId: { dbColumn: 'owner_user_id', type: 'uuid' },
      },
      labelResolvers: {
        id: { table: 'customer_deals', idColumn: 'id', labelColumn: 'title' },
        customerEntityId: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
        ownerUserId: OWNER_LABEL_RESOLVER,
      },
      dateFields: [
        { field: 'createdAt', labelKey: 'customers.analytics.dates.createdAt', labelFallback: 'Created date' },
        { field: 'expectedCloseAt', labelKey: 'customers.analytics.dates.expectedCloseAt', labelFallback: 'Expected close date' },
      ],
      filterFields: [
        { id: 'owner', field: 'ownerUserId', kind: 'user', dimension: 'owner', labelKey: 'customers.analytics.filters.owner', labelFallback: 'Owner' },
        { id: 'status', field: 'status', kind: 'option', labelKey: 'customers.analytics.filters.dealStatus', labelFallback: 'Deal status' },
        { id: 'pipelineStage', field: 'pipelineStage', kind: 'option', labelKey: 'customers.analytics.filters.dealStage', labelFallback: 'Deal stage' },
        { id: 'closureOutcome', field: 'closureOutcome', kind: 'option', labelKey: 'customers.analytics.filters.closureOutcome', labelFallback: 'Closure outcome' },
      ],
    },
  ],
  attention: [
    {
      id: 'customers.deals.pastCloseDate',
      entityId: 'customers:deals',
      labelKey: 'customers.attention.dealsPastCloseDate',
      labelFallback: 'Open deals past their expected close date: {count}',
      severity: 'medium',
      filters: [
        { field: 'status', operator: 'not_in', value: ['win', 'loose', 'won', 'lost', 'closed'] },
        { field: 'closureOutcome', operator: 'is_null' },
      ],
      olderThan: { field: 'expectedCloseAt', hours: 0 },
      href: '/backend/customers/deals',
    },
  ],
}

export default analyticsConfig
export const config = analyticsConfig
