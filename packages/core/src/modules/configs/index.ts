import './commands'
import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'configs',
  optionalRequires: [
    'attachments',
    'audit_logs',
    'business_rules',
    'cart',
    'communication_channels',
    'customer_accounts',
    'customers',
    'data_sync',
    'devices',
    'ecommerce',
    'entities',
    'forms',
    'inbox_ops',
    'integrations',
    'messages',
    'notifications',
    'payment_gateways',
    'phone_calls',
    'progress',
    'promotions',
    'push_notifications',
    'query_index',
    'sync_excel',
  ],
  title: 'Configuration',
  version: '0.1.0',
  description: 'Shared configuration storage and helpers for module settings.',
  author: 'Open Mercato Team',
  license: 'MIT',
}

