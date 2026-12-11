"use client"

import * as React from 'react'
import { EFFECTIVE_ORGANIZATION_HEADER } from '@open-mercato/shared/lib/access/effectiveOrganization'
import { registerApiRequestHeaderProvider } from '../utils/api'

export type PageAccessContextValue = {
  effectiveOrganizationId: string | null
  requiredFeatures: string[]
  adjusted?: boolean
  pageTitle?: string
  pageTitleKey?: string
}

export const PAGE_ACCESS_HEADER_PROVIDER_ID = 'page-access:effective-organization'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect

const PageAccessContext = React.createContext<PageAccessContextValue | null>(null)

type PublishedPageAccess = { token: symbol; value: PageAccessContextValue }

let publishedPageAccess: PublishedPageAccess | null = null
const publishedPageAccessListeners = new Set<() => void>()

function notifyPublishedPageAccess() {
  publishedPageAccessListeners.forEach((listener) => listener())
}

function subscribePublishedPageAccess(listener: () => void): () => void {
  publishedPageAccessListeners.add(listener)
  return () => {
    publishedPageAccessListeners.delete(listener)
  }
}

function readPublishedPageAccess(): PageAccessContextValue | null {
  return publishedPageAccess?.value ?? null
}

function readServerPageAccess(): PageAccessContextValue | null {
  return null
}

function publishPageAccess(value: PageAccessContextValue): () => void {
  const token = Symbol('page-access')
  publishedPageAccess = { token, value }
  notifyPublishedPageAccess()
  return () => {
    if (publishedPageAccess?.token !== token) return
    publishedPageAccess = null
    notifyPublishedPageAccess()
  }
}

export function PageAccessProvider({
  value,
  children,
}: {
  value: PageAccessContextValue | null
  children?: React.ReactNode
}) {
  const effectiveOrganizationId = value?.effectiveOrganizationId ?? null
  const requiredFeaturesKey = value ? JSON.stringify(value.requiredFeatures) : null
  const adjusted = value?.adjusted === true
  const pageTitle = value?.pageTitle
  const pageTitleKey = value?.pageTitleKey
  const stableValue = React.useMemo<PageAccessContextValue | null>(
    () => (requiredFeaturesKey === null
      ? null
      : {
          effectiveOrganizationId,
          requiredFeatures: JSON.parse(requiredFeaturesKey) as string[],
          ...(adjusted ? { adjusted } : {}),
          ...(pageTitle ? { pageTitle } : {}),
          ...(pageTitleKey ? { pageTitleKey } : {}),
        }),
    [effectiveOrganizationId, requiredFeaturesKey, adjusted, pageTitle, pageTitleKey],
  )
  useIsomorphicLayoutEffect(() => {
    if (!effectiveOrganizationId) return undefined
    return registerApiRequestHeaderProvider(PAGE_ACCESS_HEADER_PROVIDER_ID, () => ({
      [EFFECTIVE_ORGANIZATION_HEADER]: effectiveOrganizationId,
    }))
  }, [effectiveOrganizationId])
  useIsomorphicLayoutEffect(() => {
    if (!stableValue) return undefined
    return publishPageAccess(stableValue)
  }, [stableValue])
  return <PageAccessContext.Provider value={stableValue}>{children}</PageAccessContext.Provider>
}

/**
 * Returns the nearest `PageAccessProvider` value. Outside one (for example in the backend
 * header chrome, which the layout renders beside the page) it returns the value of the most
 * recently mounted provider, or null when none is mounted.
 */
export function usePageAccessContext(): PageAccessContextValue | null {
  const contextValue = React.useContext(PageAccessContext)
  const publishedValue = React.useSyncExternalStore(
    subscribePublishedPageAccess,
    readPublishedPageAccess,
    readServerPageAccess,
  )
  return contextValue ?? publishedValue
}
