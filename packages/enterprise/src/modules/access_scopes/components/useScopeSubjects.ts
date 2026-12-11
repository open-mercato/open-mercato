"use client"

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { AccessScopeSubjectItem } from '../data/validators'

export function useScopeSubjects(query: { userId?: string | null; roleId?: string | null }, enabled: boolean) {
  const [items, setItems] = React.useState<AccessScopeSubjectItem[]>([])
  const [hasUserAcl, setHasUserAcl] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const { userId, roleId } = query

  React.useEffect(() => {
    if (!enabled || (!userId && !roleId)) {
      setIsLoading(false)
      return
    }
    let cancelled = false
    setIsLoading(true)
    setLoadFailed(false)
    const search = new URLSearchParams()
    if (userId) search.set('userId', userId)
    if (roleId) search.set('roleId', roleId)
    apiCall<{ items?: AccessScopeSubjectItem[]; hasUserAcl?: boolean }>(`/api/access_scopes/subjects?${search.toString()}`)
      .then((response) => {
        if (cancelled) return
        if (!response.ok) {
          setLoadFailed(true)
          return
        }
        setItems(Array.isArray(response.result?.items) ? response.result.items : [])
        setHasUserAcl(response.result?.hasUserAcl === true)
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [enabled, roleId, userId])

  return { items, hasUserAcl, isLoading, loadFailed }
}
