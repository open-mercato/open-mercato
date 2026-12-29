import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

// Replaces the free-text `customerGroupId` input on the catalog price editor
// and the sales tax-rate form.
export const injectionTable: ModuleInjectionTable = {
  'crud-form:catalog.catalog_product_price:fields': [
    {
      widgetId: 'customer_groups.injection.group-picker-field',
      priority: 100,
    },
  ],
  // Issue #6414: the sales tax-rate form now passes `entityId="sales.sales_tax_rate"`,
  // so this spot resolves and the picker replaces the free-text `customerGroupId`
  // input the same way it does on the catalog price editor.
  'crud-form:sales.sales_tax_rate:fields': [
    {
      widgetId: 'customer_groups.injection.sales-tax-rate-group-picker-field',
      priority: 100,
    },
  ],
  // Membership tab on the customer/person and company detail pages (Step 1.9) —
  // mirrors `warranty_claims/widgets/injection-table.ts`'s identical two-entity
  // mapping for its own customer-facing tab.
  'detail:customers.person:tabs': [
    {
      widgetId: 'customer_groups.injection.person-groups-tab',
      kind: 'tab',
      groupLabel: 'customer_groups.groups.personTab.title',
      icon: 'users',
      priority: -30,
    },
    {
      widgetId: 'customer_groups.injection.credit-panel',
      kind: 'tab',
      groupLabel: 'customer_groups.groups.creditTab.title',
      icon: 'credit-card',
      priority: 46,
    },
  ],
  'detail:customers.company:tabs': [
    {
      widgetId: 'customer_groups.injection.person-groups-tab',
      kind: 'tab',
      groupLabel: 'customer_groups.groups.personTab.title',
      icon: 'users',
      priority: -30,
    },
    {
      widgetId: 'customer_groups.injection.credit-panel',
      kind: 'tab',
      groupLabel: 'customer_groups.groups.creditTab.title',
      icon: 'credit-card',
      priority: 46,
    },
  ],
}

export default injectionTable
