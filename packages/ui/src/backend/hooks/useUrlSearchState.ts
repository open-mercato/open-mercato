"use client"
import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'

export type UseUrlSearchStateOptions = {
  paramName?: string
}

export type UrlSearchState = [string, React.Dispatch<React.SetStateAction<string>>]

export const DEFAULT_URL_SEARCH_PARAM = 'search'

export function normalizeUrlSearchValue(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function buildUrlWithSearch(
  pathname: string,
  currentQuery: string,
  value: string,
  paramName: string = DEFAULT_URL_SEARCH_PARAM,
): string {
  const params = new URLSearchParams(currentQuery)
  const normalized = normalizeUrlSearchValue(value)
  if (normalized) params.set(paramName, normalized)
  else params.delete(paramName)
  const query = params.toString()
  return query ? `${pathname}?${query}` : pathname
}

export function useUrlSearchState(options: UseUrlSearchStateOptions = {}): UrlSearchState {
  const paramName = options.paramName ?? DEFAULT_URL_SEARCH_PARAM
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const urlSearch = normalizeUrlSearchValue(searchParams?.get(paramName))
  const [search, setSearch] = React.useState<string>(urlSearch)
  const syncedValueRef = React.useRef(urlSearch)
  const pendingLocalWritesRef = React.useRef<string[]>([])
  const prevParamNameRef = React.useRef(paramName)
  const navigationRef = React.useRef({ router, pathname, query: searchParams?.toString() ?? '', urlSearch })
  navigationRef.current = { router, pathname, query: searchParams?.toString() ?? '', urlSearch }

  React.useEffect(() => {
    if (urlSearch === syncedValueRef.current) {
      pendingLocalWritesRef.current = []
      return
    }
    const pending = pendingLocalWritesRef.current
    const echoedIndex = pending.indexOf(urlSearch)
    if (echoedIndex !== -1) {
      pendingLocalWritesRef.current = pending.slice(echoedIndex + 1)
      return
    }
    pendingLocalWritesRef.current = []
    syncedValueRef.current = urlSearch
    setSearch(urlSearch)
  }, [urlSearch])

  React.useEffect(() => {
    if (prevParamNameRef.current !== paramName) {
      prevParamNameRef.current = paramName
      const nextUrlSearch = navigationRef.current.urlSearch
      pendingLocalWritesRef.current = []
      syncedValueRef.current = nextUrlSearch
      setSearch(nextUrlSearch)
      return
    }
    const next = normalizeUrlSearchValue(search)
    if (next === syncedValueRef.current) return
    const { router: currentRouter, pathname: currentPathname, query } = navigationRef.current
    if (!currentPathname) return
    syncedValueRef.current = next
    const pending = pendingLocalWritesRef.current
    if (pending[pending.length - 1] !== next) {
      pending.push(next)
    }
    currentRouter.replace(buildUrlWithSearch(currentPathname, query, next, paramName), { scroll: false })
  }, [search, paramName])

  return [search, setSearch]
}
