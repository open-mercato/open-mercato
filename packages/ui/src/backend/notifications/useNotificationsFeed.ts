"use client"
import * as React from 'react'
import { apiCall } from '../utils/apiCall'
import {
  subscribeNotificationNew,
  emitNotificationCountChanged,
} from '@open-mercato/shared/lib/frontend/notificationEvents'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { dispatchNotificationHandlers } from './NotificationDispatcher'
import { useNotificationHandlerFeatures } from './useNotificationHandlerFeatures'
import { useNotificationActions } from './useNotificationActions'

export type UseNotificationsFeedResult = {
  notifications: NotificationDto[]
  unreadCount: number
  hasNew: boolean
  isLoading: boolean
  error: string | null
  refresh: () => void
  markAsRead: (id: string) => Promise<void>
  executeAction: (id: string, actionId: string) => Promise<{ href?: string }>
  dismiss: (id: string) => Promise<void>
  dismissUndo: { notification: NotificationDto; previousStatus: 'read' | 'unread' } | null
  undoDismiss: () => Promise<void>
  markAllRead: () => Promise<void>
}

export type UseNotificationsFeedOptions = {
  refreshNotificationsOnDispatch?: boolean
}

export type UseNotificationsFeedInternal = {
  result: UseNotificationsFeedResult
  fetchNotifications: () => Promise<void>
  invalidatePendingFetch: () => void
  lastIdRef: React.MutableRefObject<string | null>
  seenIdsRef: React.MutableRefObject<Set<string>>
  recordSeenId: (id: string) => void
  setNotifications: React.Dispatch<React.SetStateAction<NotificationDto[]>>
  setUnreadCount: React.Dispatch<React.SetStateAction<number>>
  triggerPulse: () => void
  dispatchNotifications: (items: NotificationDto[]) => void
}

const PULSE_DURATION_MS = 3000
const MAX_SEEN_NOTIFICATION_IDS = 200

export function useNotificationsFeed(
  options: UseNotificationsFeedOptions = {},
): UseNotificationsFeedInternal {
  const { refreshNotificationsOnDispatch = false } = options
  const [notifications, setNotifications] = React.useState<NotificationDto[]>([])
  const [unreadCount, setUnreadCount] = React.useState(0)
  const [hasNew, setHasNew] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const { grantedFeaturesRef, grantedFeatures } = useNotificationHandlerFeatures()
  const translate = useOptionalT()
  const translateRef = React.useRef(translate)
  React.useEffect(() => { translateRef.current = translate }, [translate])
  const lastIdRef = React.useRef<string | null>(null)
  const seenIdsRef = React.useRef<Set<string>>(new Set())
  const prevUnreadRef = React.useRef(0)
  const pulseTimeoutRef = React.useRef<number | null>(null)
  const fetchSeqRef = React.useRef(0)
  const mountedRef = React.useRef(true)
  const fetchNotificationsRef = React.useRef<() => Promise<void>>(async () => {})
  const {
    markAsRead,
    executeAction,
    dismiss,
    dismissUndo,
    undoDismiss,
    markAllRead,
    markAsReadRef,
    dismissRef,
  } = useNotificationActions(notifications, setNotifications, setUnreadCount)

  const recordSeenId = React.useCallback((id: string) => {
    const seen = seenIdsRef.current
    if (seen.has(id)) return
    if (seen.size >= MAX_SEEN_NOTIFICATION_IDS) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) {
        seen.delete(oldest)
      }
    }
    seen.add(id)
  }, [])

  const invalidatePendingFetch = React.useCallback(() => {
    fetchSeqRef.current += 1
    setIsLoading(false)
  }, [])

  const clearPulseTimeout = React.useCallback(() => {
    if (pulseTimeoutRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(pulseTimeoutRef.current)
      pulseTimeoutRef.current = null
    }
  }, [])

  const triggerPulse = React.useCallback(() => {
    setHasNew(true)
    if (typeof window === 'undefined') return
    clearPulseTimeout()
    pulseTimeoutRef.current = window.setTimeout(() => {
      setHasNew(false)
      pulseTimeoutRef.current = null
    }, PULSE_DURATION_MS)
  }, [clearPulseTimeout])

  const dispatchNotifications = React.useCallback((items: NotificationDto[]) => {
    if (items.length === 0) return
    dispatchNotificationHandlers(items, {
      features: grantedFeaturesRef.current ?? [],
      featuresPending: grantedFeaturesRef.current === undefined,
      t: translateRef.current,
      currentPath:
        typeof window === 'undefined'
          ? '/'
          : `${window.location.pathname}${window.location.search}`,
      refreshNotifications: () => {
        if (refreshNotificationsOnDispatch) {
          void fetchNotificationsRef.current()
        }
      },
      navigate: (href) => {
        if (typeof window === 'undefined' || !href.startsWith('/')) return
        window.location.assign(href)
      },
      markAsRead: async (notificationId) => markAsReadRef.current(notificationId),
      dismiss: async (notificationId) => dismissRef.current(notificationId),
    })
  }, [grantedFeaturesRef, markAsReadRef, dismissRef, refreshNotificationsOnDispatch])

  const fetchNotifications = React.useCallback(async () => {
    const seq = ++fetchSeqRef.current
    try {
      const [notifResult, countResult] = await Promise.all([
        apiCall<{ items: NotificationDto[] }>('/api/notifications?pageSize=50'),
        apiCall<{ unreadCount: number }>('/api/notifications/unread-count'),
      ])

      if (!mountedRef.current || seq !== fetchSeqRef.current) return

      if (notifResult.ok && notifResult.result) {
        const fetched = Array.isArray(notifResult.result.items) ? notifResult.result.items : []

        if (fetched.length > 0) {
          const firstId = fetched[0].id
          if (lastIdRef.current && firstId !== lastIdRef.current && !seenIdsRef.current.has(firstId)) {
            triggerPulse()
          }
          for (const item of fetched) {
            recordSeenId(item.id)
          }
          lastIdRef.current = firstId
        }

        setNotifications(fetched)
        dispatchNotifications(fetched)
      }

      if (countResult.ok && countResult.result) {
        const nextCount = Number(countResult.result.unreadCount ?? 0)
        if (Number.isFinite(nextCount)) {
          setUnreadCount(Math.max(0, nextCount))
        }
      }

      setError(null)
    } catch (err) {
      if (!mountedRef.current || seq !== fetchSeqRef.current) return
      setError(err instanceof Error ? err.message : 'Failed to fetch notifications')
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setIsLoading(false)
      }
    }
  }, [dispatchNotifications, recordSeenId, triggerPulse])

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearPulseTimeout()
    }
  }, [clearPulseTimeout])

  React.useEffect(() => {
    fetchNotificationsRef.current = fetchNotifications
  }, [fetchNotifications])

  const refresh = React.useCallback(() => {
    void fetchNotifications()
  }, [fetchNotifications])

  React.useEffect(() => {
    void fetchNotifications()
  }, [fetchNotifications])

  const replayedGrantsRef = React.useRef<string[] | undefined>(undefined)
  React.useEffect(() => {
    if (!grantedFeatures || replayedGrantsRef.current === grantedFeatures) return
    replayedGrantsRef.current = grantedFeatures
    dispatchNotifications(notifications)
  }, [notifications, grantedFeatures, dispatchNotifications])

  React.useEffect(() => {
    const unsub = subscribeNotificationNew(() => refresh())
    return unsub
  }, [refresh])

  React.useEffect(() => {
    if (unreadCount === prevUnreadRef.current) return
    prevUnreadRef.current = unreadCount
    emitNotificationCountChanged(unreadCount)
  }, [unreadCount])

  const result: UseNotificationsFeedResult = {
    notifications,
    unreadCount,
    hasNew,
    isLoading,
    error,
    refresh,
    markAsRead,
    executeAction,
    dismiss,
    dismissUndo,
    undoDismiss,
    markAllRead,
  }

  return {
    result,
    fetchNotifications,
    invalidatePendingFetch,
    lastIdRef,
    seenIdsRef,
    recordSeenId,
    setNotifications,
    setUnreadCount,
    triggerPulse,
    dispatchNotifications,
  }
}
