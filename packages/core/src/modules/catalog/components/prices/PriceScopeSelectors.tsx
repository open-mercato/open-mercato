"use client"

import * as React from 'react'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useCatalogCommercialLookups } from '../useCatalogCommercialLookups'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('catalog').child({ component: 'PriceScopeSelectors' })

type RemoteItem = Record<string, unknown>

function pickString(item: RemoteItem, ...keys: string[]): string {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.length) return value
  }
  return ''
}

async function loadOptions(
  path: string,
  params: Record<string, string>,
  mapItem: (item: RemoteItem) => ComboboxOption | null,
): Promise<ComboboxOption[]> {
  try {
    const search = new URLSearchParams(params)
    const payload = await readApiResultOrThrow<{ items?: RemoteItem[] }>(
      `${path}?${search.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
    const items = Array.isArray(payload.items) ? payload.items : []
    return items.map(mapItem).filter((option): option is ComboboxOption => option !== null)
  } catch (err) {
    logger.error('catalog.prices.scopeSelect.load', { err, path })
    return []
  }
}

async function resolveOne(
  path: string,
  idParam: string,
  id: string,
  mapItem: (item: RemoteItem) => ComboboxOption | null,
): Promise<string> {
  const options = await loadOptions(path, { [idParam]: id, pageSize: '1' }, mapItem)
  return options.find((option) => option.value === id)?.label ?? id
}

/**
 * Customers can be stored as either `/api/customers/people` or
 * `/api/customers/companies` rows — the two entities are not unioned behind
 * a single endpoint, so suggestions and label resolution must query both and
 * merge, the same pattern used by the portal user CRM-link pickers.
 */
async function loadOptionsAcrossPaths(
  paths: string[],
  params: Record<string, string>,
  mapItem: (item: RemoteItem) => ComboboxOption | null,
): Promise<ComboboxOption[]> {
  const results = await Promise.all(paths.map((path) => loadOptions(path, params, mapItem)))
  const seen = new Set<string>()
  const merged: ComboboxOption[] = []
  for (const options of results) {
    for (const option of options) {
      if (seen.has(option.value)) continue
      seen.add(option.value)
      merged.push(option)
    }
  }
  return merged
}

async function resolveAcrossPaths(
  paths: string[],
  idParam: string,
  id: string,
  mapItem: (item: RemoteItem) => ComboboxOption | null,
): Promise<string> {
  for (const path of paths) {
    const label = await resolveOne(path, idParam, id, mapItem)
    if (label !== id) return label
  }
  return id
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A typed query that is itself a record id (a pasted UUID) is searched via
 * the generic `ids=` narrowing instead of the entity's free-text `search=`
 * filter — free-text search matches title/name/sku columns, never the id
 * column, so pasting an exact id would otherwise return zero suggestions.
 */
function buildLookupParams(query: string | undefined, pageSize: string): Record<string, string> {
  const trimmed = (query ?? '').trim()
  if (UUID_PATTERN.test(trimmed)) return { ids: trimmed, pageSize: '1' }
  return { search: trimmed, pageSize }
}

export function PriceProductSelect({
  value,
  onChange,
  disabled,
}: {
  value: string
  onChange: (next: string) => void
  disabled?: boolean
}) {
  const t = useT()
  const mapItem = React.useCallback((item: RemoteItem): ComboboxOption | null => {
    const id = pickString(item, 'id')
    if (!id) return null
    const title = pickString(item, 'title', 'name') || id
    const sku = pickString(item, 'sku')
    return { value: id, label: sku ? `${title} (${sku})` : title }
  }, [])
  return (
    <ComboboxInput
      value={value}
      onChange={onChange}
      disabled={disabled}
      allowCustomValues={false}
      clearable
      placeholder={t('catalog.prices.select.product.placeholder', 'Search products…')}
      loadSuggestions={(query) => loadOptions('/api/catalog/products', buildLookupParams(query, '10'), mapItem)}
      resolveLabel={(id) => resolveOne('/api/catalog/products', 'id', id, mapItem)}
    />
  )
}

export function PriceVariantSelect({
  productId,
  value,
  onChange,
}: {
  productId: string
  value: string
  onChange: (next: string) => void
}) {
  const t = useT()
  const mapItem = React.useCallback((item: RemoteItem): ComboboxOption | null => {
    const id = pickString(item, 'id')
    if (!id) return null
    const name = pickString(item, 'name') || id
    const sku = pickString(item, 'sku')
    return { value: id, label: sku ? `${name} (${sku})` : name }
  }, [])
  const disabled = !productId
  return (
    <ComboboxInput
      value={value}
      onChange={onChange}
      disabled={disabled}
      allowCustomValues={false}
      clearable
      placeholder={
        disabled
          ? t('catalog.prices.form.field.product', 'Product')
          : t('catalog.prices.select.product.placeholder', 'Search products…')
      }
      loadSuggestions={(query) =>
        disabled
          ? Promise.resolve([])
          : loadOptions('/api/catalog/variants', { ...buildLookupParams(query, '10'), productId }, mapItem)
      }
      resolveLabel={(id) => resolveOne('/api/catalog/variants', 'id', id, mapItem)}
    />
  )
}

export function PriceCustomerSelect({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  const t = useT()
  const { customersPath, customerPaths } = useCatalogCommercialLookups()
  const resolvedCustomerPaths = React.useMemo(
    () => (customerPaths?.length ? customerPaths : (customersPath ? [customersPath] : [])),
    [customerPaths, customersPath],
  )
  const mapItem = React.useCallback((item: RemoteItem): ComboboxOption | null => {
    const id = pickString(item, 'id')
    if (!id) return null
    const name = pickString(item, 'displayName', 'display_name', 'name') || id
    const email = pickString(item, 'primaryEmail', 'primary_email')
    return { value: id, label: name, description: email || null }
  }, [])
  return (
    <ComboboxInput
      value={value}
      onChange={onChange}
      disabled={resolvedCustomerPaths.length === 0}
      allowCustomValues={false}
      clearable
      placeholder={t('catalog.prices.select.customer.placeholder', 'Search customers…')}
      loadSuggestions={(query) =>
        resolvedCustomerPaths.length
          ? loadOptionsAcrossPaths(resolvedCustomerPaths, buildLookupParams(query, '10'), mapItem)
          : Promise.resolve([])
      }
      resolveLabel={(id) =>
        resolvedCustomerPaths.length
          ? resolveAcrossPaths(resolvedCustomerPaths, 'id', id, mapItem)
          : Promise.resolve(id)
      }
    />
  )
}

export function PriceChannelSelect({
  value,
  onChange,
  disabled,
}: {
  value: string
  onChange: (next: string) => void
  disabled?: boolean
}) {
  const t = useT()
  const { channelsPath } = useCatalogCommercialLookups()
  const mapItem = React.useCallback((item: RemoteItem): ComboboxOption | null => {
    const id = pickString(item, 'id')
    if (!id) return null
    const name = pickString(item, 'name') || id
    const code = pickString(item, 'code')
    return { value: id, label: code ? `${name} (${code})` : name }
  }, [])
  return (
    <ComboboxInput
      value={value}
      onChange={onChange}
      disabled={disabled || !channelsPath}
      allowCustomValues={false}
      clearable
      placeholder={t('catalog.prices.select.channel.placeholder', 'Select a channel…')}
      loadSuggestions={(query) => channelsPath ? loadOptions(channelsPath, buildLookupParams(query, '50'), mapItem) : Promise.resolve([])}
      resolveLabel={(id) => channelsPath ? resolveOne(channelsPath, 'id', id, mapItem) : Promise.resolve(id)}
    />
  )
}

export function PricePriceKindSelect({
  value,
  onChange,
  disabled,
  clearable,
}: {
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  clearable?: boolean
}) {
  const t = useT()
  const mapItem = React.useCallback((item: RemoteItem): ComboboxOption | null => {
    const id = pickString(item, 'id')
    if (!id) return null
    const title = pickString(item, 'title') || id
    const code = pickString(item, 'code')
    return { value: id, label: code ? `${title} (${code})` : title }
  }, [])
  return (
    <ComboboxInput
      value={value}
      onChange={onChange}
      disabled={disabled}
      allowCustomValues={false}
      clearable={clearable}
      placeholder={t('catalog.prices.select.priceKind.placeholder', 'Select a price kind…')}
      loadSuggestions={(query) => loadOptions('/api/catalog/price-kinds', buildLookupParams(query, '20'), mapItem)}
      resolveLabel={(id) => resolveOne('/api/catalog/price-kinds', 'ids', id, mapItem)}
    />
  )
}

export function PriceCurrencySelect({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  const t = useT()
  const mapItem = React.useCallback((item: RemoteItem): ComboboxOption | null => {
    const code = pickString(item, 'value')
    if (!code) return null
    const label = pickString(item, 'label') || code
    return { value: code, label: label === code ? code : `${code} — ${label}` }
  }, [])
  return (
    <ComboboxInput
      value={value}
      onChange={onChange}
      allowCustomValues={false}
      placeholder={t('catalog.prices.select.currency.placeholder', 'Select a currency…')}
      loadSuggestions={(query) => loadOptions('/api/currencies/currencies/options', { search: query ?? '', limit: '20' }, mapItem)}
      resolveLabel={(id) => resolveOne('/api/currencies/currencies/options', 'search', id, mapItem)}
    />
  )
}
