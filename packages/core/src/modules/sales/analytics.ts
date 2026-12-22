import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'
import { ORDERS_RECORDS_LINK } from './lib/analyticsRecords'

export const analyticsConfig: AnalyticsModuleConfig = {
  exampleData: {
    id: 'dashboards.analytics',
    seed: async (...args) => (await import('./seed/analytics')).seedSalesAnalyticsData(...args),
    debug: async (...args) => (await import('./seed/analytics-debug')).debugSalesAnalyticsData(...args),
  },
  entities: [
    {
      entityId: 'sales:orders',
      recordEntityId: 'sales:sales_order',
      requiredFeatures: ['sales.orders.view'],
      entityConfig: {
        tableName: 'sales_orders',
        dateField: 'placed_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
        currencyField: 'currencyCode',
      },
      records: ORDERS_RECORDS_LINK,
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        grandTotalGrossAmount: { dbColumn: 'grand_total_gross_amount', type: 'numeric' },
        grandTotalNetAmount: { dbColumn: 'grand_total_net_amount', type: 'numeric' },
        subtotalGrossAmount: { dbColumn: 'subtotal_gross_amount', type: 'numeric' },
        subtotalNetAmount: { dbColumn: 'subtotal_net_amount', type: 'numeric' },
        discountTotalAmount: { dbColumn: 'discount_total_amount', type: 'numeric' },
        taxTotalAmount: { dbColumn: 'tax_total_amount', type: 'numeric' },
        lineItemCount: { dbColumn: 'line_item_count', type: 'numeric' },
        status: { dbColumn: 'status', type: 'text' },
        fulfillmentStatus: { dbColumn: 'fulfillment_status', type: 'text' },
        paymentStatus: { dbColumn: 'payment_status', type: 'text' },
        customerEntityId: { dbColumn: 'customer_entity_id', type: 'uuid' },
        channelId: { dbColumn: 'channel_id', type: 'uuid' },
        placedAt: { dbColumn: 'placed_at', type: 'timestamp' },
        currencyCode: { dbColumn: 'currency_code', type: 'text' },
        shippingAddressSnapshot: { dbColumn: 'shipping_address_snapshot', type: 'jsonb' },
      },
      labelResolvers: {
        customerEntityId: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
        channelId: { table: 'sales_channels', idColumn: 'id', labelColumn: 'name' },
      },
      dateFields: [
        { field: 'placedAt', labelKey: 'sales.analytics.dates.orderDate', labelFallback: 'Order date' },
      ],
      filterFields: [
        { id: 'status', field: 'status', kind: 'option', labelKey: 'sales.analytics.filters.orderStatus', labelFallback: 'Order status' },
        { id: 'fulfillmentStatus', field: 'fulfillmentStatus', kind: 'option', labelKey: 'sales.analytics.filters.fulfillmentStatus', labelFallback: 'Fulfillment status' },
        { id: 'paymentStatus', field: 'paymentStatus', kind: 'option', labelKey: 'sales.analytics.filters.paymentStatus', labelFallback: 'Payment status' },
        { id: 'channel', field: 'channelId', kind: 'reference', dimension: 'salesChannel', labelKey: 'sales.analytics.filters.channel', labelFallback: 'Sales channel' },
      ],
    },
    {
      entityId: 'sales:order_lines',
      recordEntityId: 'sales:sales_order_line',
      requiredFeatures: ['sales.orders.view'],
      entityConfig: {
        tableName: 'sales_order_lines',
        dateField: 'created_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
        currencyField: 'currencyCode',
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        currencyCode: { dbColumn: 'currency_code', type: 'text' },
        totalGrossAmount: { dbColumn: 'total_gross_amount', type: 'numeric' },
        totalNetAmount: { dbColumn: 'total_net_amount', type: 'numeric' },
        unitGrossPrice: { dbColumn: 'unit_gross_price', type: 'numeric' },
        quantity: { dbColumn: 'quantity', type: 'numeric' },
        productId: { dbColumn: 'product_id', type: 'uuid' },
        productVariantId: { dbColumn: 'product_variant_id', type: 'uuid' },
        status: { dbColumn: 'status', type: 'text' },
        createdAt: { dbColumn: 'created_at', type: 'timestamp' },
      },
      labelResolvers: {
        productId: { table: 'catalog_products', idColumn: 'id', labelColumn: 'title' },
        productVariantId: { table: 'catalog_product_variants', idColumn: 'id', labelColumn: 'name' },
      },
      dateFields: [
        { field: 'createdAt', labelKey: 'sales.analytics.dates.createdAt', labelFallback: 'Created date' },
      ],
      filterFields: [
        { id: 'status', field: 'status', kind: 'option', labelKey: 'sales.analytics.filters.lineStatus', labelFallback: 'Line status' },
      ],
    },
    {
      entityId: 'sales:quotes',
      recordEntityId: 'sales:sales_quote',
      requiredFeatures: ['sales.quotes.view'],
      entityConfig: {
        tableName: 'sales_quotes',
        dateField: 'created_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
        currencyField: 'currencyCode',
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        quoteNumber: { dbColumn: 'quote_number', type: 'text' },
        status: { dbColumn: 'status', type: 'text' },
        customerEntityId: { dbColumn: 'customer_entity_id', type: 'uuid' },
        channelId: { dbColumn: 'channel_id', type: 'uuid' },
        validFrom: { dbColumn: 'valid_from', type: 'timestamp' },
        validUntil: { dbColumn: 'valid_until', type: 'timestamp' },
        placedAt: { dbColumn: 'placed_at', type: 'timestamp' },
        createdAt: { dbColumn: 'created_at', type: 'timestamp' },
        currencyCode: { dbColumn: 'currency_code', type: 'text' },
        subtotalGrossAmount: { dbColumn: 'subtotal_gross_amount', type: 'numeric' },
        subtotalNetAmount: { dbColumn: 'subtotal_net_amount', type: 'numeric' },
        discountTotalAmount: { dbColumn: 'discount_total_amount', type: 'numeric' },
        taxTotalAmount: { dbColumn: 'tax_total_amount', type: 'numeric' },
        grandTotalGrossAmount: { dbColumn: 'grand_total_gross_amount', type: 'numeric' },
        grandTotalNetAmount: { dbColumn: 'grand_total_net_amount', type: 'numeric' },
        lineItemCount: { dbColumn: 'line_item_count', type: 'numeric' },
        shippingAddressSnapshot: { dbColumn: 'shipping_address_snapshot', type: 'jsonb' },
        customerSnapshot: { dbColumn: 'customer_snapshot', type: 'jsonb' },
      },
      labelResolvers: {
        customerEntityId: { table: 'customer_entities', idColumn: 'id', labelColumn: 'display_name' },
        channelId: { table: 'sales_channels', idColumn: 'id', labelColumn: 'name' },
      },
      dateFields: [
        { field: 'createdAt', labelKey: 'sales.analytics.dates.createdAt', labelFallback: 'Created date' },
        { field: 'validUntil', labelKey: 'sales.analytics.dates.validUntil', labelFallback: 'Valid until' },
      ],
      filterFields: [
        { id: 'status', field: 'status', kind: 'option', labelKey: 'sales.analytics.filters.quoteStatus', labelFallback: 'Quote status' },
        { id: 'channel', field: 'channelId', kind: 'reference', dimension: 'salesChannel', labelKey: 'sales.analytics.filters.channel', labelFallback: 'Sales channel' },
      ],
    },
  ],
  attention: [
    {
      id: 'sales.orders.unpaid',
      entityId: 'sales:orders',
      labelKey: 'sales.attention.ordersUnpaid',
      labelFallback: 'Orders unpaid for more than 3 days: {count}',
      severity: 'high',
      filters: [{ field: 'paymentStatus', operator: 'in', value: ['unpaid', 'partial'] }],
      olderThan: { field: 'placedAt', hours: 72 },
      href: '/backend/sales/orders',
    },
    {
      id: 'sales.orders.fulfillmentStalled',
      entityId: 'sales:orders',
      labelKey: 'sales.attention.ordersFulfillmentStalled',
      labelFallback: 'Orders waiting for fulfillment for more than 2 days: {count}',
      severity: 'medium',
      filters: [{ field: 'fulfillmentStatus', operator: 'in', value: ['pending', 'in_fulfillment'] }],
      olderThan: { field: 'placedAt', hours: 48 },
      href: '/backend/sales/orders',
    },
  ],
}

export default analyticsConfig
export const config = analyticsConfig
