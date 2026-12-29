import * as React from 'react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getCurrentOrganizationScopeVersion,
  readRequestOrganizationScope,
} from '@open-mercato/shared/lib/frontend/organizationEvents'
import {
  AUTH_IDENTITY_STORAGE_KEY,
  AUTH_IDENTITY_USER_STORAGE_KEY,
} from '@open-mercato/ui/backend/AuthSessionGuard'
import type { DealDetailPayload } from './types'

type LoadDataOptions = {
  cache?: boolean
}

type UseDealDataResult = {
  data: DealDetailPayload | null
  setData: React.Dispatch<React.SetStateAction<DealDetailPayload | null>>
  isLoading: boolean
  error: string | null
  isNotFound: boolean
  loadData: (options?: LoadDataOptions) => Promise<void>
  refreshLastContactedAt: () => Promise<void>
  lastContactedUnavailable: boolean
}

type DealDataCacheEntry = {
  promise: Promise<DealDetailPayload>
}

const dealDataCache = new Map<string, DealDataCacheEntry>()

let identityMarkerFailureReported = false

/**
 * Login records each identity change in local storage before it navigates, in this tab and
 * every other one, so a read started under one sign-in never answers a lookup made after
 * another. Returns `null` when the viewer cannot be identified: storage that cannot be read,
 * or a backend that has not recorded its user yet.
 */
function readAuthIdentityMarker(): [string | null, string] | null {
  if (typeof window === 'undefined') return null
  try {
    const userMarker = window.localStorage.getItem(AUTH_IDENTITY_USER_STORAGE_KEY)
    if (userMarker === null) return null
    return [window.localStorage.getItem(AUTH_IDENTITY_STORAGE_KEY), userMarker]
  } catch (storageError) {
    if (!identityMarkerFailureReported) {
      identityMarkerFailureReported = true
      reportTelemetryError(storageError, {
        module: 'customers',
        code: 'customers.deal_identity_marker_unavailable',
      })
    }
    return null
  }
}

/** A pending read is shared only between lookups made under the same known viewer and scope. */
function dealDataCacheKey(url: string): string | null {
  const identity = readAuthIdentityMarker()
  if (!identity) return null
  return JSON.stringify([
    url,
    getCurrentOrganizationScopeVersion(),
    readRequestOrganizationScope(),
    identity,
  ])
}

function fetchDealData(id: string, errorMessage: string, useCache: boolean): Promise<DealDetailPayload> {
  const url = `/api/customers/deals/${encodeURIComponent(id)}?include=stages&view=lite`
  const cacheKey = useCache ? dealDataCacheKey(url) : null
  const cached = cacheKey ? dealDataCache.get(cacheKey) : undefined
  if (cached) return cached.promise
  const promise = readApiResultOrThrow<DealDetailPayload>(url, undefined, { errorMessage })
  if (!cacheKey) return promise
  const entry = { promise }
  dealDataCache.set(cacheKey, entry)
  return entry.promise.finally(() => {
    if (dealDataCache.get(cacheKey) === entry) dealDataCache.delete(cacheKey)
  })
}

function withLastContactedAt(previous: DealDetailPayload, nextDeal: DealDetailPayload['deal']): DealDetailPayload {
  if (previous.deal.id !== nextDeal.id) return previous
  const deal = { ...previous.deal }
  if ('lastContactedAt' in nextDeal) deal.lastContactedAt = nextDeal.lastContactedAt
  else delete deal.lastContactedAt
  return { ...previous, deal }
}

export function useDealData(id: string): UseDealDataResult {
  const t = useT()
  const [data, setData] = React.useState<DealDetailPayload | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [lastContactedUnavailable, setLastContactedUnavailable] = React.useState(false)
  const initialLoadDoneRef = React.useRef(false)
  const lastContactedTokenRef = React.useRef(0)
  const targetedDealRef = React.useRef<DealDetailPayload['deal'] | null>(null)
  const activeIdRef = React.useRef(id)

  React.useLayoutEffect(() => {
    activeIdRef.current = id
    return () => {
      lastContactedTokenRef.current += 1
      targetedDealRef.current = null
    }
  }, [id])

  const loadData = React.useCallback(async (options: LoadDataOptions = {}) => {
    if (activeIdRef.current !== id) return
    const lastContactedToken = ++lastContactedTokenRef.current
    if (!id) {
      setIsNotFound(true)
      setIsLoading(false)
      return
    }
    if (!initialLoadDoneRef.current) {
      setIsLoading(true)
    }
    setError(null)
    try {
      const payload = await fetchDealData(
        id,
        t('customers.deals.detail.error.load', 'Failed to load deal.'),
        options.cache === true,
      )
      if (activeIdRef.current !== id) return
      if (lastContactedToken === lastContactedTokenRef.current) {
        targetedDealRef.current = null
        setData(payload)
        setLastContactedUnavailable(false)
      } else {
        const targetedDeal = targetedDealRef.current
        setData((previous) => {
          const newerDeal = previous?.deal.id === payload.deal.id ? previous.deal : targetedDeal
          return newerDeal ? withLastContactedAt(payload, newerDeal) : payload
        })
      }
    } catch (loadError) {
      if (activeIdRef.current !== id) return
      if ((loadError as { status?: number }).status === 404) {
        setIsNotFound(true)
      } else {
        const message =
          loadError instanceof Error
            ? loadError.message
            : t('customers.deals.detail.error.load', 'Failed to load deal.')
        setError(message)
      }
      if (!initialLoadDoneRef.current) setData(null)
    } finally {
      if (activeIdRef.current === id) {
        setIsLoading(false)
        initialLoadDoneRef.current = true
      }
    }
  }, [id, t])

  const refreshLastContactedAt = React.useCallback(async () => {
    if (!id || activeIdRef.current !== id) return
    const token = ++lastContactedTokenRef.current
    const errorMessage = t('customers.lastContacted.refreshFailed', 'Could not refresh the last contacted date')
    try {
      const { deal: nextDeal } = await fetchDealData(id, errorMessage, false)
      if (token !== lastContactedTokenRef.current) return
      targetedDealRef.current = nextDeal
      setData((previous) => previous ? withLastContactedAt(previous, nextDeal) : previous)
      setLastContactedUnavailable(false)
    } catch {
      if (token !== lastContactedTokenRef.current) return
      setLastContactedUnavailable(true)
      flash(errorMessage, 'error')
      reportTelemetryError(new Error('[internal] Deal last contacted refresh failed'), {
        module: 'customers',
        code: 'customers.last_contacted_refresh_failed',
      })
    }
  }, [id, t])

  return { data, setData, isLoading, error, isNotFound, loadData, refreshLastContactedAt, lastContactedUnavailable }
}
