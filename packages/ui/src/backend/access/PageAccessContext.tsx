"use client"

import * as React from 'react'
import { EFFECTIVE_ORGANIZATION_HEADER } from '@open-mercato/shared/lib/access/effectiveOrganization'
import { registerApiRequestHeaderProvider } from '../utils/api'

export type PageAccessContextValue = {
  effectiveOrganizationId: string | null
  requiredFeatures: string[]
}

export const PAGE_ACCESS_HEADER_PROVIDER_ID = 'page-access:effective-organization'

const PageAccessContext = React.createContext<PageAccessContextValue | null>(null)

export function PageAccessProvider({
  value,
  children,
}: {
  value: PageAccessContextValue | null
  children?: React.ReactNode
}) {
  const effectiveOrganizationId = value?.effectiveOrganizationId ?? null
  React.useEffect(() => {
    if (!effectiveOrganizationId) return undefined
    return registerApiRequestHeaderProvider(PAGE_ACCESS_HEADER_PROVIDER_ID, () => ({
      [EFFECTIVE_ORGANIZATION_HEADER]: effectiveOrganizationId,
    }))
  }, [effectiveOrganizationId])
  return <PageAccessContext.Provider value={value}>{children}</PageAccessContext.Provider>
}

export function usePageAccessContext(): PageAccessContextValue | null {
  return React.useContext(PageAccessContext)
}
