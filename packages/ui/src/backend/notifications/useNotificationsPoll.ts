"use client"
import * as React from 'react'
import { useNotificationsFeed, type UseNotificationsFeedResult } from './useNotificationsFeed'

export type UseNotificationsPollResult = UseNotificationsFeedResult

const POLL_INTERVAL = 5000

export function useNotificationsPoll(): UseNotificationsPollResult {
  const { result, fetchNotifications } = useNotificationsFeed({
    refreshNotificationsOnDispatch: true,
  })

  React.useEffect(() => {
    const interval = window.setInterval(() => {
      void fetchNotifications()
    }, POLL_INTERVAL)
    return () => window.clearInterval(interval)
  }, [fetchNotifications])

  return result
}
