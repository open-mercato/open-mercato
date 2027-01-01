"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { TagsInput, type TagsInputOption } from '@open-mercato/ui/backend/inputs/TagsInput'
import type { AccessScopeDimensionValuesResponse } from '../data/validators'
import { DIMENSIONS_API } from './useScopeDimensions'

export type DimensionValuePickerProps = {
  id?: string
  code: string
  value: string[]
  onChange: (next: string[]) => void
  disabled?: boolean
  canSearch?: boolean
  initialLabels?: Record<string, string>
}

export function dimensionValuesUrl(code: string, query?: string): string {
  const params = new URLSearchParams()
  const trimmed = query?.trim()
  if (trimmed) params.set('q', trimmed)
  const search = params.toString()
  return `${DIMENSIONS_API}/${encodeURIComponent(code)}/values${search ? `?${search}` : ''}`
}

export function DimensionValuePicker({
  id,
  code,
  value,
  onChange,
  disabled,
  canSearch = !disabled,
  initialLabels,
}: DimensionValuePickerProps) {
  const t = useT()
  const [labels, setLabels] = React.useState<Map<string, string>>(() => new Map())
  const [freeText, setFreeText] = React.useState(false)
  const codeRef = React.useRef(code)
  const requestSeqRef = React.useRef(0)

  const fetchOptions = React.useCallback(async (query?: string): Promise<TagsInputOption[]> => {
    if (!canSearch) return []
    const requestCode = code
    const seq = requestSeqRef.current + 1
    requestSeqRef.current = seq
    const response = await apiCall<AccessScopeDimensionValuesResponse>(dimensionValuesUrl(requestCode, query))
    if (codeRef.current !== requestCode || requestSeqRef.current !== seq) return []
    if (!response.ok || !response.result) return []
    const items = Array.isArray(response.result.items) ? response.result.items : []
    setFreeText(response.result.freeText === true)
    if (items.length) {
      setLabels((current) => {
        const next = new Map(current)
        for (const item of items) next.set(item.value, item.label)
        return next
      })
    }
    return items.map((item) => ({ value: item.value, label: item.label }))
  }, [canSearch, code])

  React.useEffect(() => {
    codeRef.current = code
    requestSeqRef.current += 1
    setLabels(new Map())
    setFreeText(false)
    if (canSearch) void fetchOptions()
    return () => {
      requestSeqRef.current += 1
    }
  }, [canSearch, code, fetchOptions])

  const selectedOptions = React.useMemo(
    () => value.map((entry) => ({ value: entry, label: labels.get(entry) ?? initialLabels?.[entry] ?? entry })),
    [initialLabels, labels, value],
  )

  return (
    <TagsInput
      id={id}
      value={value}
      onChange={onChange}
      loadSuggestions={canSearch ? fetchOptions : undefined}
      selectedOptions={selectedOptions}
      allowCustomValues={freeText}
      disabled={disabled}
      placeholder={freeText
        ? t('access_scopes.restrictions.freeTextPlaceholder', 'Type a value and press Enter')
        : t('access_scopes.restrictions.searchPlaceholder', 'Search values')}
    />
  )
}

export default DimensionValuePicker
