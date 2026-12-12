import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'

export const analyticsConfig: AnalyticsModuleConfig = {
  entities: [
    {
      entityId: 'customers:entities',
      recordEntityId: 'customers:customer_entity',
      requiredFeatures: ['customers.people.view', 'customers.companies.view'],
      legacyRequiredFeatures: [['customers.view']],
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
      recordEntityId: 'customers:customer_deal',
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
}

export default analyticsConfig
export const config = analyticsConfig
