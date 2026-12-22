import { defineDataset } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Status fields read their labels and defined order from the sales status
 * dictionaries (`lib/dictionaries.ts`) in the run's scope.
 */
const dictionarySource = (dictionaryKey: string) => ({ kind: 'dictionary' as const, dictionaryKey })

/**
 * Reports datasets exposed by the sales module.
 *
 * We expose four datasets because the reports runtime does not yet wire
 * `joins` through the executor (Phase 1 of the spec). Each dataset is
 * therefore flat over a single table. To analyse "orders with line items",
 * authors build either:
 *   - an `orders` summary (header rows with grand totals), or
 *   - a `order_lines` report grouped by `order_id` (one row per line; the
 *     line table already denormalises `name`, `currency_code`, prices, and
 *     status from the line itself).
 *
 * Fk fields declare a `joinTo` join with a `labelField`; the reports
 * runtime resolves display labels for returned ids in one batched lookup
 * per target dataset (with the viewer's ACL).
 */
export const datasets = [
  defineDataset({
    id: 'sales.orders',
    recordHref: '/backend/sales/orders/{id}',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.orders.label',
    descriptionKey: 'sales.reports.datasets.orders.description',
    entityType: 'sales:sales_order',
    relations: [
      { id: 'lines', dataset: 'sales.order_lines', labelKey: 'sales.reports.relations.lines', on: { local: 'id', remote: 'order_id' } },
      { id: 'invoices', dataset: 'sales.invoices', labelKey: 'sales.reports.relations.invoices', on: { local: 'id', remote: 'order_id' } },
      { id: 'payments', dataset: 'sales.payments', labelKey: 'sales.reports.relations.payments', on: { local: 'id', remote: 'order_id' } },
      { id: 'shipments', dataset: 'sales.shipments', labelKey: 'sales.reports.relations.shipments', on: { local: 'id', remote: 'order_id' } },
    ],
    joins: [
      { id: 'customer_entity', labelKey: 'sales.reports.joins.customer_entity', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'display_name' },
      { id: 'customer_contact', labelKey: 'sales.reports.joins.customer_contact', dataset: 'customers.entities', on: { local: 'customer_contact_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'display_name' },
    ],
    requiredFeatures: ['sales.orders.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    // Columns with an index behind the organization / tenant scope (sales data/entities.ts).
    indexedFields: ['placed_at', 'status', 'fulfillment_status', 'payment_status', 'order_number', 'customer_entity_id'],
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.order.id', kind: 'id' },
      {
        key: 'order_number',
        labelKey: 'sales.reports.fields.order.order_number',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      { key: 'external_reference', labelKey: 'sales.reports.fields.order.external_reference', kind: 'text' },
      { key: 'customer_reference', labelKey: 'sales.reports.fields.order.customer_reference', kind: 'text' },
      { key: 'customer_entity_id', labelKey: 'sales.reports.fields.order.customer_entity_id', kind: 'fk', joinTo: 'customer_entity' },
      { key: 'customer_contact_id', labelKey: 'sales.reports.fields.order.customer_contact_id', kind: 'fk', joinTo: 'customer_contact' },
      { key: 'currency_code', labelKey: 'sales.reports.fields.order.currency_code', kind: 'enum' },
      { key: 'status', labelKey: 'sales.reports.fields.order.status', kind: 'enum', labelSource: dictionarySource('sales.order_status'), orderSource: dictionarySource('sales.order_status') },
      { key: 'fulfillment_status', labelKey: 'sales.reports.fields.order.fulfillment_status', kind: 'enum', labelSource: dictionarySource('sales.order_status'), orderSource: dictionarySource('sales.order_status') },
      { key: 'payment_status', labelKey: 'sales.reports.fields.order.payment_status', kind: 'enum', labelSource: dictionarySource('sales.payment_status'), orderSource: dictionarySource('sales.payment_status') },
      {
        key: 'subtotal_net_amount',
        labelKey: 'sales.reports.fields.order.subtotal_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'subtotal_gross_amount',
        labelKey: 'sales.reports.fields.order.subtotal_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'grand_total_net_amount',
        labelKey: 'sales.reports.fields.order.grand_total_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'grand_total_gross_amount',
        labelKey: 'sales.reports.fields.order.grand_total_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'placed_at',
        labelKey: 'sales.reports.fields.order.placed_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'created_at',
        labelKey: 'sales.reports.fields.order.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'updated_at',
        labelKey: 'sales.reports.fields.order.updated_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'placed_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'sales.order_lines',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.order_lines.label',
    descriptionKey: 'sales.reports.datasets.order_lines.description',
    entityType: 'sales:sales_order_line',
    joins: [
      { id: 'order', labelKey: 'sales.reports.joins.order', dataset: 'sales.orders', on: { local: 'order_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'order_number' },
      { id: 'product', labelKey: 'sales.reports.joins.product', dataset: 'catalog.products', on: { local: 'product_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'title' },
      { id: 'product_variant', labelKey: 'sales.reports.joins.product_variant', dataset: 'catalog.variants', on: { local: 'product_variant_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'name' },
    ],
    requiredFeatures: ['sales.orders.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.order_line.id', kind: 'id' },
      { key: 'order_id', labelKey: 'sales.reports.fields.order_line.order_id', kind: 'fk', joinTo: 'order' },
      {
        key: 'line_number',
        labelKey: 'sales.reports.fields.order_line.line_number',
        kind: 'integer',
        aggregations: ['count', 'max'],
      },
      {
        key: 'kind',
        labelKey: 'sales.reports.fields.order_line.kind',
        kind: 'enum',
        options: ['product', 'shipping', 'service', 'discount', 'manual'],
      },
      { key: 'status', labelKey: 'sales.reports.fields.order_line.status', kind: 'enum', labelSource: dictionarySource('sales.order_line_status'), orderSource: dictionarySource('sales.order_line_status') },
      { key: 'product_id', labelKey: 'sales.reports.fields.order_line.product_id', kind: 'fk', joinTo: 'product' },
      { key: 'product_variant_id', labelKey: 'sales.reports.fields.order_line.product_variant_id', kind: 'fk', joinTo: 'product_variant' },
      { key: 'name', labelKey: 'sales.reports.fields.order_line.name', kind: 'text', aggregations: ['count', 'count_distinct'] },
      {
        key: 'quantity',
        labelKey: 'sales.reports.fields.order_line.quantity',
        kind: 'float',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      { key: 'quantity_unit', labelKey: 'sales.reports.fields.order_line.quantity_unit', kind: 'enum' },
      {
        key: 'fulfilled_quantity',
        labelKey: 'sales.reports.fields.order_line.fulfilled_quantity',
        kind: 'float',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'invoiced_quantity',
        labelKey: 'sales.reports.fields.order_line.invoiced_quantity',
        kind: 'float',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'returned_quantity',
        labelKey: 'sales.reports.fields.order_line.returned_quantity',
        kind: 'float',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      { key: 'currency_code', labelKey: 'sales.reports.fields.order_line.currency_code', kind: 'enum' },
      {
        key: 'unit_price_net',
        labelKey: 'sales.reports.fields.order_line.unit_price_net',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['avg', 'min', 'max'],
      },
      {
        key: 'unit_price_gross',
        labelKey: 'sales.reports.fields.order_line.unit_price_gross',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['avg', 'min', 'max'],
      },
      {
        key: 'discount_amount',
        labelKey: 'sales.reports.fields.order_line.discount_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'tax_amount',
        labelKey: 'sales.reports.fields.order_line.tax_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'total_net_amount',
        labelKey: 'sales.reports.fields.order_line.total_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'total_gross_amount',
        labelKey: 'sales.reports.fields.order_line.total_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
    ],
    defaultSort: [
      { field: 'order_id', dir: 'asc' },
      { field: 'line_number', dir: 'asc' },
    ],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'sales.quotes',
    recordHref: '/backend/sales/quotes/{id}',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.quotes.label',
    descriptionKey: 'sales.reports.datasets.quotes.description',
    entityType: 'sales:sales_quote',
    relations: [
      { id: 'lines', dataset: 'sales.quote_lines', labelKey: 'sales.reports.relations.lines', on: { local: 'id', remote: 'quote_id' } },
    ],
    joins: [
      { id: 'customer_entity', labelKey: 'sales.reports.joins.customer_entity', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'display_name' },
      { id: 'customer_contact', labelKey: 'sales.reports.joins.customer_contact', dataset: 'customers.entities', on: { local: 'customer_contact_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'display_name' },
      { id: 'converted_order', labelKey: 'sales.reports.joins.converted_order', dataset: 'sales.orders', on: { local: 'converted_order_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'order_number' },
    ],
    requiredFeatures: ['sales.quotes.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.quote.id', kind: 'id' },
      {
        key: 'quote_number',
        labelKey: 'sales.reports.fields.quote.quote_number',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      { key: 'external_reference', labelKey: 'sales.reports.fields.quote.external_reference', kind: 'text' },
      { key: 'customer_reference', labelKey: 'sales.reports.fields.quote.customer_reference', kind: 'text' },
      { key: 'customer_entity_id', labelKey: 'sales.reports.fields.quote.customer_entity_id', kind: 'fk', joinTo: 'customer_entity' },
      { key: 'customer_contact_id', labelKey: 'sales.reports.fields.quote.customer_contact_id', kind: 'fk', joinTo: 'customer_contact' },
      { key: 'currency_code', labelKey: 'sales.reports.fields.quote.currency_code', kind: 'enum' },
      { key: 'status', labelKey: 'sales.reports.fields.quote.status', kind: 'enum', labelSource: dictionarySource('sales.order_status'), orderSource: dictionarySource('sales.order_status') },
      {
        key: 'subtotal_net_amount',
        labelKey: 'sales.reports.fields.quote.subtotal_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'subtotal_gross_amount',
        labelKey: 'sales.reports.fields.quote.subtotal_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'grand_total_net_amount',
        labelKey: 'sales.reports.fields.quote.grand_total_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'grand_total_gross_amount',
        labelKey: 'sales.reports.fields.quote.grand_total_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      { key: 'converted_order_id', labelKey: 'sales.reports.fields.quote.converted_order_id', kind: 'fk', joinTo: 'converted_order' },
      {
        key: 'valid_from',
        labelKey: 'sales.reports.fields.quote.valid_from',
        kind: 'datetime',
        aggregations: ['min', 'max'],
      },
      {
        key: 'valid_until',
        labelKey: 'sales.reports.fields.quote.valid_until',
        kind: 'datetime',
        aggregations: ['min', 'max'],
      },
      {
        key: 'placed_at',
        labelKey: 'sales.reports.fields.quote.placed_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'created_at',
        labelKey: 'sales.reports.fields.quote.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'updated_at',
        labelKey: 'sales.reports.fields.quote.updated_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'created_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'sales.quote_lines',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.quote_lines.label',
    descriptionKey: 'sales.reports.datasets.quote_lines.description',
    entityType: 'sales:sales_quote_line',
    joins: [
      { id: 'quote', labelKey: 'sales.reports.joins.quote', dataset: 'sales.quotes', on: { local: 'quote_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'quote_number' },
      { id: 'product', labelKey: 'sales.reports.joins.product', dataset: 'catalog.products', on: { local: 'product_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'title' },
      { id: 'product_variant', labelKey: 'sales.reports.joins.product_variant', dataset: 'catalog.variants', on: { local: 'product_variant_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'name' },
    ],
    requiredFeatures: ['sales.quotes.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.quote_line.id', kind: 'id' },
      { key: 'quote_id', labelKey: 'sales.reports.fields.quote_line.quote_id', kind: 'fk', joinTo: 'quote' },
      {
        key: 'line_number',
        labelKey: 'sales.reports.fields.quote_line.line_number',
        kind: 'integer',
        aggregations: ['count', 'max'],
      },
      {
        key: 'kind',
        labelKey: 'sales.reports.fields.quote_line.kind',
        kind: 'enum',
        options: ['product', 'shipping', 'service', 'discount', 'manual'],
      },
      { key: 'status', labelKey: 'sales.reports.fields.quote_line.status', kind: 'enum', labelSource: dictionarySource('sales.order_line_status'), orderSource: dictionarySource('sales.order_line_status') },
      { key: 'product_id', labelKey: 'sales.reports.fields.quote_line.product_id', kind: 'fk', joinTo: 'product' },
      { key: 'product_variant_id', labelKey: 'sales.reports.fields.quote_line.product_variant_id', kind: 'fk', joinTo: 'product_variant' },
      { key: 'name', labelKey: 'sales.reports.fields.quote_line.name', kind: 'text', aggregations: ['count', 'count_distinct'] },
      {
        key: 'quantity',
        labelKey: 'sales.reports.fields.quote_line.quantity',
        kind: 'float',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      { key: 'quantity_unit', labelKey: 'sales.reports.fields.quote_line.quantity_unit', kind: 'enum' },
      { key: 'currency_code', labelKey: 'sales.reports.fields.quote_line.currency_code', kind: 'enum' },
      {
        key: 'unit_price_net',
        labelKey: 'sales.reports.fields.quote_line.unit_price_net',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['avg', 'min', 'max'],
      },
      {
        key: 'unit_price_gross',
        labelKey: 'sales.reports.fields.quote_line.unit_price_gross',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['avg', 'min', 'max'],
      },
      {
        key: 'discount_amount',
        labelKey: 'sales.reports.fields.quote_line.discount_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'tax_amount',
        labelKey: 'sales.reports.fields.quote_line.tax_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'total_net_amount',
        labelKey: 'sales.reports.fields.quote_line.total_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'total_gross_amount',
        labelKey: 'sales.reports.fields.quote_line.total_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
    ],
    defaultSort: [
      { field: 'quote_id', dir: 'asc' },
      { field: 'line_number', dir: 'asc' },
    ],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'sales.invoices',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.invoices.label',
    descriptionKey: 'sales.reports.datasets.invoices.description',
    entityType: 'sales:sales_invoice',
    joins: [
      { id: 'order', labelKey: 'sales.reports.joins.order', dataset: 'sales.orders', on: { local: 'order_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'order_number' },
    ],
    requiredFeatures: ['sales.invoices.manage'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.invoice.id', kind: 'id' },
      { key: 'order_id', labelKey: 'sales.reports.fields.invoice.order_id', kind: 'fk', joinTo: 'order' },
      {
        key: 'invoice_number',
        labelKey: 'sales.reports.fields.invoice.invoice_number',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      { key: 'status', labelKey: 'sales.reports.fields.invoice.status', kind: 'enum', labelSource: dictionarySource('sales.order_status'), orderSource: dictionarySource('sales.order_status') },
      { key: 'currency_code', labelKey: 'sales.reports.fields.invoice.currency_code', kind: 'enum' },
      {
        key: 'issue_date',
        labelKey: 'sales.reports.fields.invoice.issue_date',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'due_date',
        labelKey: 'sales.reports.fields.invoice.due_date',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'subtotal_net_amount',
        labelKey: 'sales.reports.fields.invoice.subtotal_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'discount_total_amount',
        labelKey: 'sales.reports.fields.invoice.discount_total_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'tax_total_amount',
        labelKey: 'sales.reports.fields.invoice.tax_total_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'grand_total_net_amount',
        labelKey: 'sales.reports.fields.invoice.grand_total_net_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'grand_total_gross_amount',
        labelKey: 'sales.reports.fields.invoice.grand_total_gross_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'paid_total_amount',
        labelKey: 'sales.reports.fields.invoice.paid_total_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'outstanding_amount',
        labelKey: 'sales.reports.fields.invoice.outstanding_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'created_at',
        labelKey: 'sales.reports.fields.invoice.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'issue_date', dir: 'desc' }],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'sales.payments',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.payments.label',
    descriptionKey: 'sales.reports.datasets.payments.description',
    entityType: 'sales:sales_payment',
    joins: [
      { id: 'order', labelKey: 'sales.reports.joins.order', dataset: 'sales.orders', on: { local: 'order_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'order_number' },
    ],
    requiredFeatures: ['sales.orders.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.payment.id', kind: 'id' },
      { key: 'order_id', labelKey: 'sales.reports.fields.payment.order_id', kind: 'fk', joinTo: 'order' },
      { key: 'payment_method_id', labelKey: 'sales.reports.fields.payment.payment_method_id', kind: 'fk' },
      {
        key: 'payment_reference',
        labelKey: 'sales.reports.fields.payment.payment_reference',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      { key: 'status', labelKey: 'sales.reports.fields.payment.status', kind: 'enum', labelSource: dictionarySource('sales.payment_status'), orderSource: dictionarySource('sales.payment_status') },
      { key: 'currency_code', labelKey: 'sales.reports.fields.payment.currency_code', kind: 'enum' },
      {
        key: 'amount',
        labelKey: 'sales.reports.fields.payment.amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'captured_amount',
        labelKey: 'sales.reports.fields.payment.captured_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'refunded_amount',
        labelKey: 'sales.reports.fields.payment.refunded_amount',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'received_at',
        labelKey: 'sales.reports.fields.payment.received_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'captured_at',
        labelKey: 'sales.reports.fields.payment.captured_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'created_at',
        labelKey: 'sales.reports.fields.payment.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'created_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),

  defineDataset({
    id: 'sales.shipments',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.shipments.label',
    descriptionKey: 'sales.reports.datasets.shipments.description',
    entityType: 'sales:sales_shipment',
    joins: [
      { id: 'order', labelKey: 'sales.reports.joins.order', dataset: 'sales.orders', on: { local: 'order_id', remote: 'id' }, cardinality: 'many-to-one', labelField: 'order_number' },
    ],
    requiredFeatures: ['sales.orders.view'],
    // No per-user row rule on this entity: users with the same features see the same rows.
    rowScope: 'organization',
    fields: [
      { key: 'id', labelKey: 'sales.reports.fields.shipment.id', kind: 'id' },
      { key: 'order_id', labelKey: 'sales.reports.fields.shipment.order_id', kind: 'fk', joinTo: 'order' },
      {
        key: 'shipment_number',
        labelKey: 'sales.reports.fields.shipment.shipment_number',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      { key: 'shipping_method_id', labelKey: 'sales.reports.fields.shipment.shipping_method_id', kind: 'fk' },
      { key: 'status', labelKey: 'sales.reports.fields.shipment.status', kind: 'enum', labelSource: dictionarySource('sales.shipment_status'), orderSource: dictionarySource('sales.shipment_status') },
      {
        key: 'carrier_name',
        labelKey: 'sales.reports.fields.shipment.carrier_name',
        kind: 'text',
        aggregations: ['count', 'count_distinct'],
      },
      {
        key: 'shipped_at',
        labelKey: 'sales.reports.fields.shipment.shipped_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'delivered_at',
        labelKey: 'sales.reports.fields.shipment.delivered_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
      {
        key: 'weight_value',
        labelKey: 'sales.reports.fields.shipment.weight_value',
        kind: 'float',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      { key: 'weight_unit', labelKey: 'sales.reports.fields.shipment.weight_unit', kind: 'enum' },
      { key: 'currency_code', labelKey: 'sales.reports.fields.shipment.currency_code', kind: 'enum' },
      {
        key: 'declared_value_net',
        labelKey: 'sales.reports.fields.shipment.declared_value_net',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'declared_value_gross',
        labelKey: 'sales.reports.fields.shipment.declared_value_gross',
        kind: 'money',
        currencyField: 'currency_code',
        aggregations: ['sum', 'avg', 'min', 'max'],
      },
      {
        key: 'created_at',
        labelKey: 'sales.reports.fields.shipment.created_at',
        kind: 'datetime',
        aggregations: ['min', 'max', 'count'],
      },
    ],
    defaultSort: [{ field: 'created_at', dir: 'desc' }],
    defaultPageSize: 50,
  }),
]

export default datasets
