"use client"
import * as React from 'react'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '../injection/useAppEvent'
import { useAppEventCoalesced } from '../injection/useAppEventCoalesced'
import { MAX_NOTIFICATIONS, useNotificationsFeed, type UseNotificationsFeedResult } from './useNotificationsFeed'

type NotificationCreatedPayload = {
  recipientUserId?: string
  notification?: NotificationDto
}

type NotificationBatchCreatedPayload = {
  recipientUserIds?: string[]
  count?: number
}

export type UseNotificationsSseResult = UseNotificationsFeedResult

export function useNotificationsSse(): UseNotificationsSseResult {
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

  useAppEvent(
    'notifications.notification.created',
    (event: AppEventPayload) => {
      const payload = event.payload as NotificationCreatedPayload
      const notification = payload?.notification
      if (!notification || !notification.id) {
        void fetchNotifications()
        return
      }
      if (isOffPageRead(notification)) return
      const previous = currentItems.current.find((item) => item.id === notification.id)
      if (previous) {
        const incomingGeneration = Date.parse(notification.createdAt)
        const currentGeneration = Date.parse(previous.createdAt)
        if (
          incomingGeneration < currentGeneration
          || (incomingGeneration === currentGeneration && notification.status === 'unread' && previous.status !== 'unread')
        ) return
      }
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
      dispatchNotifications([notification])
    },
    [
      fetchNotifications,
      recordOptimisticNotification,
      dispatchNotifications,
      lastIdRef,
      seenIdsRef,
      setNotifications,
      triggerPulse,
    ],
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

  return result
}
