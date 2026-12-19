"use client"
import * as React from 'react'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '../injection/useAppEvent'
import { useNotificationsFeed, type UseNotificationsFeedResult } from './useNotificationsFeed'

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
  const {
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
  } = useNotificationsFeed()

  useAppEvent(
    'notifications.notification.created',
    (event: AppEventPayload) => {
      const payload = event.payload as NotificationCreatedPayload
      const notification = payload?.notification
      if (!notification || !notification.id) {
        void fetchNotifications()
        return
      }
      if (notification.id === lastIdRef.current) return
      const alreadySeen = seenIdsRef.current.has(notification.id)
      invalidatePendingFetch()
      lastIdRef.current = notification.id
      recordSeenId(notification.id)
      setNotifications((prev) => [notification, ...prev.filter((item) => item.id !== notification.id)].slice(0, 50))
      if (!alreadySeen) {
        if (notification.status === 'unread') {
          setUnreadCount((prev) => prev + 1)
        }
        triggerPulse()
      }
      dispatchNotifications([notification])
    },
    [
      fetchNotifications,
      invalidatePendingFetch,
      dispatchNotifications,
      lastIdRef,
      seenIdsRef,
      recordSeenId,
      setNotifications,
      setUnreadCount,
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
