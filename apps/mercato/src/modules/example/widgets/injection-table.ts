import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

/**
 * Example module injection table
 * Maps injection spot IDs to widget IDs for automatic widget injection
 *
 * Declared as ONE object literal with no env-flag branching on purpose: the
 * fact extractor (`packages/cli/src/lib/generators/module-extension-facts.ts`
 * → `readRootObject` → `staticValue`) can only fold a statically known value,
 * so an export built by a ternary published ZERO contributions and every
 * scaffolded app read this canonical module as contributing nothing.
 *
 * Cross-module entries (customers / catalog / sales) are therefore always
 * present. They are inert when their host module is absent, because each one is
 * keyed on a spot id only that module renders. Gate behavior inside the widget,
 * or with `metadata.requiredModules` on the widget — never by branching the
 * exported table value.
 */
export const injectionTable: ModuleInjectionTable = {
  'calendar:customers.event-types': 'example.injection.calendar-visit',
  'crud-form:customers.customer_interaction': 'example.injection.visit-availability',
  // Portal dashboard widgets — showcase widget injection for customer portal
  'portal:dashboard:sections': [
    { widgetId: 'example.injection.portal-stats', priority: 5 },
    { widgetId: 'example.injection.portal-recent-activity', priority: 10 },
    { widgetId: 'example.injection.portal-quick-links', priority: 20 },
  ],

  // Example module demo surfaces
  'crud-form:example.todo': 'example.injection.crud-validation',
  'widget:example.injection.crud-validation:addon': {
    widgetId: 'example.injection.crud-validation-addon',
    priority: 50,
  },
  'example:phase-c-handlers': 'example.injection.crud-validation',
  // Client-side module-override probe (#5152 / #5844). The first widget is disabled
  // from `src/modules.ts`, the second is not; TC-UMES-023 asserts the first stays
  // absent and the second stays visible once the browser bootstrap has re-registered
  // this registry.
  'example:override-probe': [
    { widgetId: 'example.injection.override-probe', priority: 10 },
    { widgetId: 'example.injection.override-probe-control', priority: 20 },
  ],
  // Public login-form extension point. The widget only claims the flow for the
  // `@login-probe.example` domain, so ordinary password login is untouched; TC-AUTH-072
  // uses it to prove the `login` bootstrap profile loads the injection registry.
  'auth.login:form': {
    widgetId: 'example.injection.login-provider-probe',
    priority: 50,
  },
  // Selected-row bulk action on the module's own Todo table. The spot id is
  // `data-table:<tableId>:bulk-actions` where `<tableId>` is the host's
  // `extensionTableId`, which DataTable derives from `perspective.tableId`.
  'data-table:example.todos.list:bulk-actions': {
    widgetId: 'example.injection.todo-bulk-complete',
    priority: 20,
  },
  'menu:sidebar:main': {
    widgetId: 'example.injection.example-menus',
    priority: 50,
  },
  'menu:topbar:profile-dropdown': {
    widgetId: 'example.injection.example-profile-menu',
    priority: 50,
  },

  // Customer page injections.
  // Backward-compatible aliasing: support both legacy and current customer form spot ids.
  'crud-form:customers.person:fields': {
    widgetId: 'example.injection.customer-priority-field',
    priority: 40,
  },
  'crud-form:customers.company:fields': {
    widgetId: 'example.injection.customer-priority-field',
    priority: 40,
  },
  'crud-form:customers.deal:fields': {
    widgetId: 'example.injection.customer-priority-field',
    priority: 40,
  },
  'crud-form:customers.customer_entity:fields': {
    widgetId: 'example.injection.customer-priority-field',
    priority: 40,
  },
  // Backward-compatible aliasing: support both legacy and current people table ids.
  'data-table:customers.people:columns': {
    widgetId: 'example.injection.customer-priority-column',
    priority: 30,
  },
  'data-table:customers.people.list:columns': {
    widgetId: 'example.injection.customer-priority-column',
    priority: 30,
  },
  'data-table:customers.people:filters': {
    widgetId: 'example.injection.customer-priority-filter',
    priority: 30,
  },
  'data-table:customers.people.list:filters': {
    widgetId: 'example.injection.customer-priority-filter',
    priority: 30,
  },
  'data-table:customers.people:row-actions': {
    widgetId: 'example.injection.customer-priority-row-action',
    priority: 30,
  },
  'data-table:customers.people.list:row-actions': {
    widgetId: 'example.injection.customer-priority-row-action',
    priority: 30,
  },
  'data-table:customers.people:bulk-actions': {
    widgetId: 'example.injection.customer-priority-bulk-actions',
    priority: 30,
  },
  'data-table:customers.people.list:bulk-actions': {
    widgetId: 'example.injection.customer-priority-bulk-actions',
    priority: 30,
  },
  'customers.person.detail:details': {
    widgetId: 'example.injection.customer-priority-detail',
    priority: 30,
  },

  // Inject the validation widget into catalog CRUD forms
  'crud-form:catalog.product': 'example.injection.crud-validation',
  'crud-form:catalog.catalog_product': 'example.injection.crud-validation',
  'crud-form:catalog.variant': 'example.injection.crud-validation',
  'crud-form:catalog.catalog_variant': 'example.injection.crud-validation',

  // Ledger posting examples for the invoice and credit memo pages and lists
  'detail:sales.invoice:header': {
    widgetId: 'example.injection.billing-ledger-status',
    priority: 30,
  },
  'detail:sales.credit_memo:header': {
    widgetId: 'example.injection.billing-ledger-status',
    priority: 30,
  },
  'data-table:sales.invoices:columns': {
    widgetId: 'example.injection.billing-ledger-column',
    priority: 30,
  },
  'data-table:sales.credit_memos:columns': {
    widgetId: 'example.injection.billing-ledger-column',
    priority: 30,
  },
  'data-table:sales.invoices:row-actions': {
    widgetId: 'example.injection.billing-ledger-row-action',
    priority: 30,
  },
  'data-table:sales.credit_memos:row-actions': {
    widgetId: 'example.injection.billing-ledger-row-action',
    priority: 30,
  },

  // Add example todos tab to sales quote/order detail pages
  'sales.document.detail.quote:tabs': [
    {
      widgetId: 'example.injection.sales-todos',
      kind: 'tab',
      groupLabel: 'example.salesTodos.tabLabel',
      priority: -10,
    },
  ],
  'sales.document.detail.order:tabs': [
    {
      widgetId: 'example.injection.sales-todos',
      kind: 'tab',
      groupLabel: 'example.salesTodos.tabLabel',
      priority: -10,
    },
  ],

  // Catalog products table header: quick SEO health report
  'data-table:catalog.products:header': {
    widgetId: 'example.injection.catalog-seo-report',
    kind: 'stack',
    priority: 5,
  },
}

export default injectionTable
