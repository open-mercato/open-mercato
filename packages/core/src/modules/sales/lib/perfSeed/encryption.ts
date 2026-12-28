import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  createRowEncryptor as createSharedRowEncryptor,
  resolvePerfEncryptionService,
  type RowEncryptor,
  type SeedScope,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'

export { resolvePerfEncryptionService, type RowEncryptor }

export type RowEncryptorOptions = {
  service: TenantDataEncryptionService | null
  em?: EntityManager
  scope: SeedScope
  schema?: TableSchemaInfo | null
  tableColumns?: Map<string, Set<string>> | null
  jsonbColumns?: Map<string, Set<string>> | null
}

const DEFAULT_JSONB_COLUMNS_BY_TABLE: Record<string, ReadonlySet<string>> = {
  sales_orders: new Set([
    'customer_snapshot',
    'billing_address_snapshot',
    'shipping_address_snapshot',
    'address_custom_values',
    'tax_info',
    'shipping_method_snapshot',
    'delivery_window_snapshot',
    'payment_method_snapshot',
    'totals_snapshot',
    'metadata',
  ]),
  sales_quotes: new Set([
    'customer_snapshot',
    'billing_address_snapshot',
    'shipping_address_snapshot',
    'address_custom_values',
    'tax_info',
    'shipping_method_snapshot',
    'delivery_window_snapshot',
    'payment_method_snapshot',
    'totals_snapshot',
    'metadata',
    'approval_requirement',
  ]),
  sales_document_addresses: new Set(['custom_values']),
}

export function createRowEncryptor(options: RowEncryptorOptions): RowEncryptor {
  return createSharedRowEncryptor({
    service: options.service,
    em: options.em,
    scope: options.scope,
    schema: options.schema,
    tableColumns: options.tableColumns,
    jsonbColumns: options.jsonbColumns,
    fallbackJsonbColumns: DEFAULT_JSONB_COLUMNS_BY_TABLE,
  })
}

export function resolveSalesEncryptionService(
  container: Pick<AppContainer, 'hasRegistration' | 'resolve'>,
  em: EntityManager,
): TenantDataEncryptionService | null {
  return resolvePerfEncryptionService(container, em)
}
