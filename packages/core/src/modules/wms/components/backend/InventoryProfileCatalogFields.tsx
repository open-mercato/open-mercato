"use client"

import * as React from 'react'
import type { CrudCustomFieldRenderProps, CrudFieldOption } from '@open-mercato/ui/backend/CrudForm'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { loadCatalogVariantOptions } from './wmsLookupLoaders'

type ProductFieldProps = CrudCustomFieldRenderProps & {
  seedOptions?: CrudFieldOption[]
  loadProductOptions: (query?: string) => Promise<CrudFieldOption[]>
}

type VariantFieldProps = CrudCustomFieldRenderProps & {
  seedOptions?: CrudFieldOption[]
  seedProductId?: string | null
}

function readId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function InventoryProfileProductField({
  id,
  value,
  error,
  autoFocus,
  disabled,
  setValue,
  setFormValue,
  seedOptions,
  loadProductOptions,
}: ProductFieldProps) {
  const productId = readId(value)
  return (
    <ComboboxInput
      id={id}
      value={productId}
      onChange={(next) => {
        if (next === productId) return
        setValue(next)
        setFormValue?.('catalogVariantId', '')
      }}
      seedOptions={seedOptions}
      loadSuggestions={loadProductOptions}
      allowCustomValues={false}
      autoFocus={autoFocus}
      disabled={disabled}
      aria-invalid={Boolean(error)}
      aria-required
    />
  )
}

export function InventoryProfileVariantField({
  id,
  value,
  values,
  error,
  disabled,
  setValue,
  seedOptions,
  seedProductId,
}: VariantFieldProps) {
  const productId = readId(values?.catalogProductId)
  const loadProductVariants = React.useCallback(
    (query?: string) => loadCatalogVariantOptions(query, productId),
    [productId],
  )
  return (
    <ComboboxInput
      key={productId}
      id={id}
      value={readId(value)}
      onChange={setValue}
      seedOptions={productId === seedProductId ? seedOptions : undefined}
      loadSuggestions={loadProductVariants}
      allowCustomValues={false}
      clearable
      disabled={disabled || !productId}
      aria-invalid={Boolean(error)}
    />
  )
}
