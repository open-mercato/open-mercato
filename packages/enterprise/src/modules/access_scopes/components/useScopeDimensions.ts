"use client"

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { AccessScopeDimensionItem } from '../data/validators'

export const DIMENSIONS_API = '/api/access_scopes/dimensions'

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export function dimensionLabel(item: Pick<AccessScopeDimensionItem, 'code' | 'label' | 'labelKey'>, t: Translate): string {
  if (item.label) return item.label
  if (item.labelKey) return t(item.labelKey, item.code)
  return item.code
}

export function useScopeDimensions(enabled = true) {
  const [items, setItems] = React.useState<AccessScopeDimensionItem[]>([])
  const [isLoading, setIsLoading] = React.useState(enabled)
  const [loadFailed, setLoadFailed] = React.useState(false)

  const load = React.useCallback(async () => {
    if (!enabled) {
      setIsLoading(false)
      return
    }
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const response = await apiCall<{ items?: AccessScopeDimensionItem[] }>(DIMENSIONS_API)
      if (response.ok) {
        setItems(Array.isArray(response.result?.items) ? response.result.items : [])
      } else {
        setItems([])
        setLoadFailed(true)
      }
    } catch {
      setItems([])
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [enabled])

  React.useEffect(() => {
    void load()
  }, [load])

  return { items, isLoading, loadFailed, load }
}
