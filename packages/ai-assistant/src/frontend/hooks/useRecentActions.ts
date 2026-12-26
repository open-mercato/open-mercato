'use client'

import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'

import { useState, useCallback, useEffect } from 'react'
import type { RecentAction } from '../types'
import { RECENT_ACTIONS_KEY, MAX_RECENT_ACTIONS } from '../constants'

export function useRecentActions() {
  const version = useOrganizationScopeVersion()
  const [recentActions, setRecentActions] = useState<RecentAction[]>([])

  // Load from localStorage on mount
  useEffect(() => {
    setRecentActions([])
    try { window.localStorage.removeItem(RECENT_ACTIONS_KEY) } catch { return }
  }, [version])

  const addRecentAction = useCallback((action: Omit<RecentAction, 'id' | 'timestamp'>) => {
    setRecentActions((prev) => {
      const newAction: RecentAction = {
        ...action,
        id: crypto.randomUUID(),
        timestamp: Date.now(),
      }
      // Remove duplicates by toolName, add new at start
      const filtered = prev.filter((a) => a.toolName !== action.toolName)
      const updated = [newAction, ...filtered].slice(0, MAX_RECENT_ACTIONS)
      return updated
    })
  }, [])

  const clearRecentActions = useCallback(() => {
    setRecentActions([])
  }, [])

  return {
    recentActions,
    addRecentAction,
    clearRecentActions,
  }
}
