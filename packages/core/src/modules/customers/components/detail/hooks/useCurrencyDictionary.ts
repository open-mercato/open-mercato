"use client"

import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { type QueryClient, useQueryClient, useQuery } from '@tanstack/react-query'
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

const STALE_TIME = 5 * 60 * 1000

function currencyQueryOptions(scopeVersion: number) {
  return {
    queryKey: ['customers', 'dictionaries', 'currency', scopeVersion] as const,
    queryFn: fetchCurrencyDictionary,
    staleTime: STALE_TIME,
    gcTime: STALE_TIME,
    retry: false,
  }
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

export function useCurrencyDictionary(enabled = true) {
  const scopeVersion = useOrganizationScopeVersion()
  const client = useQueryClient()
  const query = useQuery({ ...currencyQueryOptions(scopeVersion), enabled })
  const refetch = React.useCallback(
    () => client.fetchQuery(currencyQueryOptions(scopeVersion)),
    [client, scopeVersion],
  )
  const error = enabled ? query.error : null
  return {
    data: enabled ? query.data ?? null : null,
    error,
    isLoading: enabled && query.isPending,
    isError: Boolean(error),
    refetch,
  }
}

export async function ensureCurrencyDictionary(queryClient: QueryClient) {
  return queryClient.fetchQuery(currencyQueryOptions(getCurrentOrganizationScopeVersion()))
}
