export type PackedKernelModule = { id: string; from: string }

const CORE = '@open-mercato/core'

export const PACKED_KERNEL_CORE_MODULE_IDS = [
  'api_docs', 'api_keys', 'attachments', 'audit_logs', 'auth', 'configs', 'data_sync',
  'design_system', 'dictionaries', 'directory', 'entities', 'feature_toggles', 'forms',
  'integrations', 'messages', 'notifications', 'payment_gateways', 'perspectives', 'progress',
  'query_index', 'seeds', 'translations',
] as const

export const PACKED_KERNEL_MODULES: readonly PackedKernelModule[] = [
  ...PACKED_KERNEL_CORE_MODULE_IDS.map((id) => ({ id, from: CORE })),
  { id: 'events', from: '@open-mercato/events' },
  { id: 'search', from: '@open-mercato/search' },
]

export const PACKED_KERNEL_MODULE_IDS: readonly string[] = PACKED_KERNEL_MODULES.map((module) => module.id)

export const KERNEL_EXCLUDED_CORE_DIRECTORIES: Readonly<Record<string, string>> = {
  __tests__: 'Shared test helpers, not a module.',
  core: 'Shared test helpers, not a module.',
  widgets: 'Kept in core as an injection library; it has no module index to enable.',
  ledger: 'Unassigned in the modularization spec; pending a maintainer keep/move decision.',
  sales_invoices_gl_posting: 'Sales and ledger integration; its business-module dependencies are not part of the kernel.',
  wms_customers: 'Optional WMS connector for Customers; the kernel ships neither business module.',
  wms_sales: 'Optional WMS connector for Sales and Catalog; the kernel ships none of those business modules.',
  journal_entry_line_dimensions: 'Ledger line dimensions; requires ledger, which is not part of the kernel.',
}

export const SEPARATE_BUSINESS_PACKAGES = [
  'assisted-selling', 'availability', 'business-rules', 'cart', 'catalog', 'communication-channels',
  'currencies', 'customer-accounts', 'customer-groups', 'customers', 'dashboards',
  'devices', 'ecommerce', 'eudr', 'inbox-ops', 'phone-calls', 'planner', 'portal',
  'promotions', 'push-notifications', 'resources', 'sales', 'shipping-carriers',
  'staff', 'sync-excel', 'upgrade-actions', 'warranty-claims', 'wms', 'workflows',
] as const
