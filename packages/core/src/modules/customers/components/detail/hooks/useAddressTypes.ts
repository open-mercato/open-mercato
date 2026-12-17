import * as React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import {
  customerDictionaryQueryOptions,
  ensureCustomerDictionary,
  invalidateCustomerDictionary,
} from './useCustomerDictionary'

export type AddressTypeOption = { value: string; label: string }

export type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

type UseAddressTypesResult = {
  options: AddressTypeOption[]
  map: Map<string, string>
  loading: boolean
  error: string | null
  createType: (value: string) => Promise<void>
  refresh: () => Promise<void>
}

const EMPTY_OPTIONS: AddressTypeOption[] = []
const EMPTY_MAP = new Map<string, string>()

export function useAddressTypes(t: Translator, enabled = true): UseAddressTypesResult {
  const queryClient = useQueryClient()
  const scopeVersion = useOrganizationScopeVersion()
  const [creating, setCreating] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const { data, isLoading, isFetching, refetch } = useQuery({
    ...customerDictionaryQueryOptions('address-types', scopeVersion),
    enabled,
  })

  const options = React.useMemo<AddressTypeOption[]>(() => {
    if (!enabled || !data?.entries) return EMPTY_OPTIONS
    return data.entries
      .map((entry) => ({ value: entry.value, label: entry.label }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [data, enabled])

  const map = React.useMemo(() => {
    if (!enabled || options.length === 0) return EMPTY_MAP
    return options.reduce((acc, entry) => {
      acc.set(entry.value, entry.label)
      return acc
    }, new Map<string, string>())
  }, [enabled, options])

  const createType = React.useCallback(
    async (value: string) => {
      if (!enabled) return
      const trimmed = value.trim()
      if (!trimmed.length || creating) return
      setCreating(true)
      setError(null)
      try {
        const call = await apiCall<Record<string, unknown>>('/api/customers/dictionaries/address-types', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ value: trimmed }),
        })
        const payload = call.result ?? null
        if (!call.ok) {
          const message =
            typeof payload?.error === 'string'
              ? payload.error
              : t('customers.people.detail.addresses.types.errorSave', 'Failed to save address type')
          setError(message)
          flash(message, 'error')
          return
        }
        await invalidateCustomerDictionary(queryClient, 'address-types')
        await ensureCustomerDictionary(queryClient, 'address-types', scopeVersion)
        await refetch()
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : t('customers.people.detail.addresses.types.errorSave', 'Failed to save address type')
        setError(message)
        flash(message, 'error')
      } finally {
        setCreating(false)
      }
    },
    [creating, enabled, queryClient, refetch, scopeVersion, t],
  )

  const refresh = React.useCallback(async () => {
    if (!enabled) return
    setError(null)
    await invalidateCustomerDictionary(queryClient, 'address-types')
    await ensureCustomerDictionary(queryClient, 'address-types', scopeVersion)
    await refetch()
  }, [enabled, queryClient, refetch, scopeVersion])

  React.useEffect(() => {
    if (!enabled) {
      setError(null)
      return
    }
    if (!data?.entries || data.entries.length) return
    setError(null)
  }, [data, enabled])

  return {
    options,
    map,
    loading: enabled && (isLoading || isFetching || creating),
    error: enabled ? error : null,
    createType,
    refresh,
  }
}
