<<<<<<< HEAD
import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'
=======
import type {
  AnalyticsLabelResolverConfig,
  AnalyticsModuleConfig,
  AnalyticsStarterView,
  AnalyticsStarterViewBlock,
} from '@open-mercato/shared/modules/analytics'
import { CLOSED_DEAL_STATUS_LIST } from './lib/dealStatus'
import { CUSTOMERS_RECORDS_LINK } from './lib/analyticsRecords'

const OWNER_LABEL_RESOLVER: AnalyticsLabelResolverConfig = {
  table: 'users',
  idColumn: 'id',
  labelColumn: 'name',
  fallbackLabelColumn: 'email',
  tenantScoped: true,
}

const DEALS = 'customers:deals'
const CUSTOM_METRIC_WIDGET = 'dashboards.analytics.customMetric'
const DEALS_DATA_FEATURES = ['analytics.view', 'customers.deals.view']

function dealsMetricBlock(
  size: AnalyticsStarterViewBlock['size'],
  title: { key: string; fallback: string },
  settings: Record<string, unknown>,
  query?: AnalyticsStarterViewBlock['query'],
): AnalyticsStarterViewBlock {
  return {
    widgetId: CUSTOM_METRIC_WIDGET,
    size,
    dataFeatures: DEALS_DATA_FEATURES,
    primary: true,
    titleKey: title.key,
    titleFallback: title.fallback,
    settings: { entityType: DEALS, dateRangeMode: 'global', ...settings },
    ...(query ? { query } : {}),
  }
}

const CRM_STARTER_VIEW: AnalyticsStarterView = {
  id: 'crm',
  nameKey: 'customers.analytics.starterViews.crm.name',
  nameFallback: 'CRM',
  blocks: [
    dealsMetricBlock(
      'sm',
      { key: 'customers.analytics.starterViews.crm.openPipeline', fallback: 'Open pipeline' },
      { metricField: 'valueAmount', aggregate: 'sum', visualization: 'kpi' },
      {
        entityType: DEALS,
        filters: [
          { filterId: 'closureOutcome', operator: 'in', values: [], includeEmpty: true },
          { filterId: 'status', operator: 'not_in', values: [...CLOSED_DEAL_STATUS_LIST] },
        ],
      },
    ),
    dealsMetricBlock(
      'sm',
      { key: 'customers.analytics.starterViews.crm.dealsCreated', fallback: 'Deals created' },
      { metricField: 'id', aggregate: 'count', visualization: 'kpi' },
    ),
    dealsMetricBlock(
      'sm',
      { key: 'customers.analytics.starterViews.crm.wonDeals', fallback: 'Won deals' },
      { metricField: 'valueAmount', aggregate: 'sum', visualization: 'kpi' },
      { entityType: DEALS, dateField: 'closedAt', filters: [{ filterId: 'closureOutcome', operator: 'in', values: ['won'] }] },
    ),
    { widgetId: 'dashboards.analytics.newCustomersKpi', size: 'sm' },
    { widgetId: 'dashboards.analytics.pipelineSummary', size: 'md', dataFeatures: DEALS_DATA_FEATURES, primary: true },
    dealsMetricBlock(
      'md',
      { key: 'customers.analytics.starterViews.crm.dealsByOwner', fallback: 'Deals by owner' },
      { metricField: 'id', aggregate: 'count', groupByField: 'ownerUserId', visualization: 'breakdown', limit: 10 },
    ),
    { widgetId: 'customers.dashboard.nextInteractions', size: 'md' },
    { widgetId: 'customers.dashboard.todos', size: 'md' },
    { widgetId: 'customers.dashboard.newDeals', size: 'md' },
    { widgetId: 'dashboards.attention', size: 'md' },
  ],
}
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))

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
        displayName: { dbColumn: 'display_name', type: 'text' },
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
<<<<<<< HEAD
=======
        closedAt: { dbColumn: 'closed_at', type: 'timestamp' },
        ownerUserId: { dbColumn: 'owner_user_id', type: 'uuid' },
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
      },
      labelResolvers: {
        customerEntityId: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
      },
<<<<<<< HEAD
=======
      dateFields: [
        { field: 'createdAt', labelKey: 'customers.analytics.dates.createdAt', labelFallback: 'Created date' },
        { field: 'closedAt', labelKey: 'customers.analytics.dates.closedAt', labelFallback: 'Actual close date' },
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
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
    },
  ],
}

export default analyticsConfig
export const config = analyticsConfig
