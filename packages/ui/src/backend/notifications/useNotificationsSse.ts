"use client"
import * as React from 'react'
import { apiCall } from '../utils/apiCall'
import {
  subscribeNotificationNew,
  emitNotificationCountChanged,
} from '@open-mercato/shared/lib/frontend/notificationEvents'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '../injection/useAppEvent'
<<<<<<< HEAD
import { dispatchNotificationHandlers } from './NotificationDispatcher'
import { useNotificationHandlerFeatures } from './useNotificationHandlerFeatures'
import { useNotificationActions } from './useNotificationActions'
=======
import { useAppEventCoalesced } from '../injection/useAppEventCoalesced'
import { MAX_NOTIFICATIONS, shouldKeepCurrentNotification, useNotificationsFeed, type UseNotificationsFeedResult } from './useNotificationsFeed'
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))

type NotificationCreatedPayload = {
  recipientUserId?: string
  notification?: NotificationDto
}

type NotificationBatchCreatedPayload = {
  recipientUserIds?: string[]
  count?: number
}

export type UseNotificationsSseResult = {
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

export function useNotificationsSse(): UseNotificationsSseResult {
<<<<<<< HEAD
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
  const prevUnreadRef = React.useRef(0)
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
        // SSE already applied the notification payload or refreshed the list.
      },
      navigate: (href) => {
        if (typeof window === 'undefined' || !href.startsWith('/')) return
        window.location.assign(href)
      },
      markAsRead: async (notificationId) => markAsReadRef.current(notificationId),
      dismiss: async (notificationId) => dismissRef.current(notificationId),
    })
  }, [grantedFeaturesRef, markAsReadRef, dismissRef])

  const fetchNotifications = React.useCallback(async () => {
    try {
      const [notifResult, countResult] = await Promise.all([
        apiCall<{ items: NotificationDto[] }>('/api/notifications?pageSize=50'),
        apiCall<{ unreadCount: number }>('/api/notifications/unread-count'),
      ])

      if (notifResult.ok && notifResult.result) {
        const fetched = notifResult.result.items
        setNotifications(fetched)
        if (fetched.length > 0) {
          lastIdRef.current = fetched[0].id
          dispatchNotifications(fetched)
        }
      }

      if (countResult.ok && countResult.result) {
        setUnreadCount(countResult.result.unreadCount)
      }

      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch notifications')
    } finally {
      setIsLoading(false)
    }
  }, [dispatchNotifications])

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
=======
  const currentItems = React.useRef<NotificationDto[]>([])
  const {
    result,
    fetchNotifications,
    recordOptimisticNotification,
    lastIdRef,
    seenIdsRef,
    setNotifications,
    triggerPulse,
    dispatchNotifications,
  } = useNotificationsFeed({ liveItemsRef: currentItems })

  const isOffPageRead = (notification?: NotificationDto) =>
    notification?.status === 'read'
    && (notification.readAt != null || currentItems.current.length >= MAX_NOTIFICATIONS)
    && !currentItems.current.some((item) => item.id === notification.id)

  useAppEventCoalesced(
    'notifications.notification.created',
    () => { void fetchNotifications() },
    [fetchNotifications],
    { filter: (event) => isOffPageRead((event.payload as NotificationCreatedPayload)?.notification) },
  )
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))

  useAppEvent(
    'notifications.notification.created',
    (event: AppEventPayload) => {
      const payload = event.payload as NotificationCreatedPayload
      const notification = payload?.notification
      if (!notification || !notification.id) {
        void fetchNotifications()
        return
      }
<<<<<<< HEAD
      if (notification.id === lastIdRef.current) return
      lastIdRef.current = notification.id
      setNotifications((prev) => [notification, ...prev.filter((item) => item.id !== notification.id)].slice(0, 50))
      if (notification.status === 'unread') {
        setUnreadCount((prev) => prev + 1)
      }
      setHasNew(true)
      window.setTimeout(() => setHasNew(false), 3000)
=======
      if (isOffPageRead(notification)) return
      const previous = currentItems.current.find((item) => item.id === notification.id)
      if (shouldKeepCurrentNotification(previous, notification)) return
      const identical = previous && JSON.stringify(previous) === JSON.stringify(notification)
      if (notification.status === 'read' && previous && (notification.readAt || previous.status === 'unread')) {
        if (identical) return
        currentItems.current = currentItems.current.map((item) => item.id === notification.id ? notification : item)
        setNotifications(currentItems.current)
        recordOptimisticNotification(notification, previous)
        return
      }
      if (identical && notification.id === lastIdRef.current) return
      const alreadySeen = seenIdsRef.current.has(notification.id)
      if (alreadySeen && !previous) {
        void fetchNotifications()
        return
      }
      lastIdRef.current = notification.id
      currentItems.current = [notification, ...currentItems.current.filter((item) => item.id !== notification.id)].slice(0, MAX_NOTIFICATIONS)
      setNotifications(currentItems.current)
      if (!identical) recordOptimisticNotification(notification, previous)
      if (!alreadySeen && notification.status === 'unread') triggerPulse()
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
      dispatchNotifications([notification])
    },
    [fetchNotifications, dispatchNotifications],
  )

  useAppEvent(
    'notifications.notification.batch_created',
    (event: AppEventPayload) => {
      const payload = event.payload as NotificationBatchCreatedPayload
      if (!payload || typeof payload !== 'object') return
      void fetchNotifications()
    },
    [fetchNotifications],
  )

  useAppEvent(BRIDGE_RECONNECTED_EVENT_ID, () => {
    void fetchNotifications()
  }, [fetchNotifications])

  React.useEffect(() => {
    const onFocus = () => {
      void fetchNotifications()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [fetchNotifications])

  return {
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
}
