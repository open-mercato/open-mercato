import {
  createRowEncryptor as createSharedRowEncryptor,
  resolvePerfEncryptionService,
  type RowEncryptor,
  type RowEncryptorOptions,
} from '@open-mercato/shared/lib/perfSeed'

export const CATALOG_FALLBACK_JSONB_COLUMNS: Record<string, ReadonlySet<string>> = {
  catalog_product_option_schemas: new Set(['schema', 'metadata']),
  catalog_product_categories: new Set(['ancestor_ids', 'child_ids', 'descendant_ids', 'metadata']),
  catalog_products: new Set(['dimensions', 'metadata']),
  catalog_product_variants: new Set(['dimensions', 'metadata', 'option_values']),
  catalog_product_offers: new Set(['metadata']),
  catalog_product_unit_conversions: new Set(['metadata']),
  catalog_product_variant_prices: new Set(['metadata']),
  catalog_price_history_entries: new Set(['metadata']),
  catalog_services: new Set(['metadata']),
}

export function createRowEncryptor(options: RowEncryptorOptions): RowEncryptor {
  return createSharedRowEncryptor({
    ...options,
    fallbackJsonbColumns: options.fallbackJsonbColumns ?? CATALOG_FALLBACK_JSONB_COLUMNS,
  })
}

export { resolvePerfEncryptionService, type RowEncryptor, type RowEncryptorOptions }
