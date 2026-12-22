import './commands'
import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'configs',
  optionalRequires: [
    'attachments',
    'audit_logs',
    'cart',
    'customers',
    'devices',
    'ecommerce',
    'entities',
    'payment_gateways',
    'phone_calls',
    'promotions',
    'query_index',
  ],
  title: 'Configuration',
  version: '0.1.0',
  description: 'Shared configuration storage and helpers for module settings.',
  author: 'Open Mercato Team',
  license: 'MIT',
}

