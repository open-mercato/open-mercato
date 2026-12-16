'use client'
import * as React from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import {
  subscribeOrganizationScopeChanged,
  type OrganizationScopeChangedDetail,
} from '@open-mercato/shared/lib/frontend/organizationEvents'

export type OrganizationScopeBoundaryProps = {
  active: boolean
  children: React.ReactNode
}

/**
 * Remounts its children whenever the active organization/tenant scope changes.
 *
 * The org/tenant switcher calls `router.refresh()` on a scope change, which re-runs
 * server components but does NOT remount client components: pages that fetch in a
 * mount `useEffect` or through React Query keep showing the previous scope's data.
 * On a real scope change this boundary cancels and removes every cached React Query
 * query, then remounts its children, so each page fetches again under the new scope.
 * Queries are removed rather than invalidated so nothing refetches for the old
 * observers and the remounted page shows a loading state instead of stale rows.
 */
export function OrganizationScopeBoundary({ active, children }: OrganizationScopeBoundaryProps) {
  const queryClient = React.useContext(QueryClientContext)
  const [scopeKey, setScopeKey] = React.useState(0)
  const lastScopeRef = React.useRef<OrganizationScopeChangedDetail | null>(null)
  const hasInitializedScopeRef = React.useRef(false)
  const activeRef = React.useRef(active)
  activeRef.current = active

  React.useEffect(() => {
    return subscribeOrganizationScopeChanged((detail) => {
      const prev = lastScopeRef.current
      lastScopeRef.current = detail
      if (!hasInitializedScopeRef.current) {
        hasInitializedScopeRef.current = true
        return
      }
      if (
        prev &&
        prev.organizationId === detail.organizationId &&
        prev.tenantId === detail.tenantId
      ) {
        return
      }
      if (!activeRef.current) return
      if (queryClient) {
        void queryClient.cancelQueries()
        queryClient.removeQueries()
      }
      setScopeKey((current) => current + 1)
    })
  }, [queryClient])

  if (!active) {
    return <>{children}</>
  }

  return <React.Fragment key={scopeKey}>{children}</React.Fragment>
}
