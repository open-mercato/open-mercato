"use client"

import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { QueryClient } from '@tanstack/react-query'
import * as React from 'react'

export type CurrencyDictionaryEntry = {
  id: string
  value: string
  label: string
  color?: string | null
  icon?: string | null
}

export type CurrencyDictionaryPayload = {
  id: string
  entries: CurrencyDictionaryEntry[]
}

function currencyQueryKey(scopeVersion: number) {
  return ['customers', 'dictionaries', 'currency', scopeVersion] as const
}

const STALE_TIME = 5 * 60 * 1000

type CurrencyDictionaryCacheEntry = { promise: Promise<CurrencyDictionaryPayload>; client: QueryClient }

const cache = new Map<number, CurrencyDictionaryCacheEntry>()

function storeCacheEntry(cacheKey: number, entry: CurrencyDictionaryCacheEntry) {
  for (const key of Array.from(cache.keys())) {
    if (key !== cacheKey) cache.delete(key)
  }
  cache.set(cacheKey, entry)
}

/** What a caller without read access to the currency dictionary gets: no options, and no error. */
export const FORBIDDEN_CURRENCY_DICTIONARY: CurrencyDictionaryPayload = { id: '', entries: [] }

export async function fetchCurrencyDictionary(): Promise<CurrencyDictionaryPayload> {
  let payload: Record<string, unknown>
  try {
    payload = await readApiResultOrThrow<Record<string, unknown>>(
      '/api/customers/dictionaries/currency',
      undefined,
      { errorMessage: 'Failed to load currency dictionary.' },
    )
  } catch (err) {
    // A role without access to this auxiliary lookup still opens the page: degrade to no options.
    if (err instanceof ForbiddenError) return FORBIDDEN_CURRENCY_DICTIONARY
    throw err
  }
  const id = typeof payload?.id === 'string' ? payload.id : ''
  if (!id) {
    throw new Error('Currency dictionary is not configured yet.')
  }
  const entriesRaw = Array.isArray(payload?.entries) ? payload.entries : []
  const entries: CurrencyDictionaryEntry[] = entriesRaw
    .map((entry: Record<string, unknown>): CurrencyDictionaryEntry | null => {
      const value = typeof entry.value === 'string' ? entry.value.trim().toUpperCase() : ''
      const label =
        typeof entry.label === 'string' && entry.label.trim().length
          ? entry.label.trim()
          : value
      const entryId = typeof entry.id === 'string' ? entry.id : value
      if (!value) return null
      const color = typeof entry.color === 'string' && entry.color.trim().length ? entry.color.trim() : null
      const icon = typeof entry.icon === 'string' && entry.icon.trim().length ? entry.icon.trim() : null
      return { id: entryId, value, label, color, icon }
    })
    .filter((entry: CurrencyDictionaryEntry | null): entry is CurrencyDictionaryEntry => entry !== null)
  return { id, entries }
}

export function resetCurrencyDictionaryCacheForTests() {
  cache.clear()
}

export function useCurrencyDictionary(enabled = true) {
  const [, forceRender] = React.useReducer((c) => c + 1, 0)
  const scopeVersion = useOrganizationScopeVersion()
  const queryKey = React.useMemo(() => currencyQueryKey(scopeVersion), [scopeVersion])
  const entry = enabled ? cache.get(scopeVersion) : undefined
  const result = entry?.client.getQueryState<CurrencyDictionaryPayload>(queryKey)

  React.useEffect(() => {
    if (!enabled) return
    if (entry?.client.getQueryData(queryKey)) {
      forceRender()
      return
    }
    const client = entry?.client ?? new QueryClient()
    const promise = entry?.promise ?? client.fetchQuery({ queryKey, queryFn: fetchCurrencyDictionary, staleTime: STALE_TIME, gcTime: STALE_TIME })
    if (!entry) storeCacheEntry(scopeVersion, { promise, client })
    let active = true
    const refresh = () => {
      if (active) forceRender()
    }
    void promise.then(refresh, refresh)
    return () => { active = false }
  }, [enabled, scopeVersion, queryKey])

  const data = entry?.client.getQueryData<CurrencyDictionaryPayload>(queryKey) ?? null
  const isLoading = enabled && !data && !(result && result.status === 'error')
  const error = (result && result.status === 'error') ? result.error ?? null : null
  const refetch = React.useCallback(async () => {
    const current = cache.get(scopeVersion)
    const client = current?.client ?? new QueryClient()
    const promise = client.fetchQuery({ queryKey, queryFn: fetchCurrencyDictionary, staleTime: STALE_TIME, gcTime: STALE_TIME })
    storeCacheEntry(scopeVersion, { promise, client })
    const payload = await promise
    forceRender()
    return payload
  }, [scopeVersion, queryKey])
  return { data, error, isLoading, isError: Boolean(error), refetch }
}

export async function ensureCurrencyDictionary(queryClient: QueryClient) {
  const scopeVersion = getCurrentOrganizationScopeVersion()
  const queryKey = currencyQueryKey(scopeVersion)
  const existing = cache.get(scopeVersion)
  if (existing) return existing.promise
  const promise = queryClient.fetchQuery({ queryKey, queryFn: fetchCurrencyDictionary, staleTime: STALE_TIME, gcTime: STALE_TIME })
  storeCacheEntry(scopeVersion, { promise, client: queryClient })
  return promise
}
