import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'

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
      },
      labelResolvers: {
        id: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
      },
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
      },
      labelResolvers: {
        id: { table: 'customer_deals', idColumn: 'id', labelColumn: 'title' },
        customerEntityId: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
      },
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
