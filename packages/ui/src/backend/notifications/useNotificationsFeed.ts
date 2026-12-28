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
  liveItemsRef?: React.MutableRefObject<NotificationDto[]>
}

export type UseNotificationsFeedInternal = {
  result: UseNotificationsFeedResult
  fetchNotifications: () => Promise<void>
  recordOptimisticNotification: (notification: NotificationDto, previous?: NotificationDto) => void
  lastIdRef: React.MutableRefObject<string | null>
  seenIdsRef: React.MutableRefObject<Set<string>>
  setNotifications: React.Dispatch<React.SetStateAction<NotificationDto[]>>
  triggerPulse: () => void
  dispatchNotifications: (items: NotificationDto[]) => void
}

export const MAX_NOTIFICATIONS = 50
const PULSE_DURATION_MS = 3000
const MAX_SEEN_NOTIFICATION_IDS = 200

export function shouldKeepCurrentNotification(current: NotificationDto | undefined, incoming: NotificationDto): boolean {
  if (!current) return false
  const currentTime = Date.parse(current.createdAt)
  const incomingTime = Date.parse(incoming.createdAt)
  if (incomingTime !== currentTime) return incomingTime < currentTime
  if (incoming.status === 'unread') return current.status !== 'unread'
  return incoming.status === 'read' && current.status === 'actioned'
}

function requestUnreadCount() {
  return apiCall<{ unreadCount: number }>('/api/notifications/unread-count')
}

export function useNotificationsFeed(
  options: UseNotificationsFeedOptions = {},
): UseNotificationsFeedInternal {
  const { refreshNotificationsOnDispatch = false, liveItemsRef } = options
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
  const optimisticEntriesRef = React.useRef<Array<{ notification: NotificationDto; atSeq: number }>>([])
  const localUnreadRevisionRef = React.useRef(0)
  const initialFetchDoneRef = React.useRef(false)
  const prevUnreadRef = React.useRef(0)
  const pulseTimeoutRef = React.useRef<number | null>(null)
  const fetchSeqRef = React.useRef(0)
  const mountedRef = React.useRef(true)
  const fetchNotificationsRef = React.useRef<() => Promise<void>>(async () => {})
  const setLocalUnreadCount = React.useCallback((next: React.SetStateAction<number>) => {
    localUnreadRevisionRef.current += 1
    setUnreadCount(next)
  }, [])
  const {
    markAsRead,
    executeAction,
    dismiss,
    dismissUndo,
    undoDismiss,
    markAllRead: markCurrentItemsRead,
    markAsReadRef,
    dismissRef,
  } = useNotificationActions(notifications, setNotifications, setLocalUnreadCount, liveItemsRef)

  const recordSeenId = React.useCallback((id: string) => {
    const seen = seenIdsRef.current
    if (seen.has(id)) {
      seen.delete(id)
      seen.add(id)
      return
    }
    if (seen.size >= MAX_SEEN_NOTIFICATION_IDS) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) {
        seen.delete(oldest)
      }
    }
    seen.add(id)
  }, [])

  const recordOptimisticNotification = React.useCallback((notification: NotificationDto, previous?: NotificationDto) => {
    const atSeq = fetchSeqRef.current
    const remaining = optimisticEntriesRef.current.filter((entry) => entry.notification.id !== notification.id)
    remaining.unshift({ notification, atSeq })
    optimisticEntriesRef.current = remaining.slice(0, MAX_NOTIFICATIONS)
    recordSeenId(notification.id)
    const delta = Number(notification.status === 'unread') - Number(previous?.status === 'unread')
    if (delta !== 0) {
      setLocalUnreadCount((prev) => Math.max(0, prev + delta))
    }
    setIsLoading(false)
  }, [recordSeenId, setLocalUnreadCount])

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
    const isCurrentFetch = () => mountedRef.current && seq === fetchSeqRef.current
    const unreadRevision = localUnreadRevisionRef.current
    const itemsAtStart = new Set(liveItemsRef?.current)
    try {
      const [notifResult, initialCountResult] = await Promise.all([
        apiCall<{ items: NotificationDto[] }>('/api/notifications?pageSize=50'),
        requestUnreadCount(),
      ])

      if (!isCurrentFetch()) return

      const pendingOptimistic = optimisticEntriesRef.current.filter((entry) => entry.atSeq >= seq)

      if (notifResult.ok && notifResult.result) {
        const items = Array.isArray(notifResult.result.items) ? notifResult.result.items : []
        const live = new Map(liveItemsRef?.current.map((item) => [item.id, item]))
        const fetched = items.map((item) => {
          const current = live.get(item.id)
          if (!current || itemsAtStart.has(current)) return item
          return shouldKeepCurrentNotification(current, item) ? current : item
        })
        const fetchedById = new Map(fetched.map((item) => [item.id, item]))
        const pending = new Map<string, NotificationDto>()
        for (const { notification } of pendingOptimistic) {
          if (!shouldKeepCurrentNotification(fetchedById.get(notification.id), notification)) {
            pending.set(notification.id, notification)
          }
        }
        const merged = [
          ...Array.from(pending.values()).filter((item) => item.status !== 'read' || !fetchedById.has(item.id)),
          ...fetched.flatMap((item) => {
            const update = pending.get(item.id)
            if (!update) return [item]
            return update.status === 'read' ? [update] : []
          }),
        ].slice(0, MAX_NOTIFICATIONS)

        if (
          initialFetchDoneRef.current
          && fetched.length > 0
          && lastIdRef.current
          && fetched[0].id !== lastIdRef.current
          && !seenIdsRef.current.has(fetched[0].id)
        ) {
          triggerPulse()
        }
        initialFetchDoneRef.current = true
        for (let i = merged.length - 1; i >= 0; i -= 1) {
          recordSeenId(merged[i].id)
        }
        if (merged.length > 0) {
          lastIdRef.current = merged[0].id
        }

        // Only retain entries from fetches at least as new as this one that were not yet returned.
        optimisticEntriesRef.current = pendingOptimistic.filter((entry) => !fetchedById.has(entry.notification.id))
        setNotifications(merged)
        dispatchNotifications(fetched)
      }

      let countResult = initialCountResult
      if (unreadRevision !== localUnreadRevisionRef.current) {
        let localUnreadRevision: number
        do {
          localUnreadRevision = localUnreadRevisionRef.current
          countResult = await requestUnreadCount()
          if (!isCurrentFetch()) return
        } while (localUnreadRevision !== localUnreadRevisionRef.current)
      }
      if (countResult.ok && countResult.result) {
        const nextCount = Number(countResult.result.unreadCount ?? 0)
        if (Number.isFinite(nextCount)) {
          setUnreadCount(Math.max(0, nextCount))
        }
      }

      setError(null)
    } catch (err) {
      if (!isCurrentFetch()) return
      setError(err instanceof Error ? err.message : 'Failed to fetch notifications')
    } finally {
      if (isCurrentFetch()) {
        setIsLoading(false)
      }
    }
  }, [dispatchNotifications, liveItemsRef, recordSeenId, triggerPulse])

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

  const markAllRead = React.useCallback(async () => {
    await markCurrentItemsRead()
    const visible = liveItemsRef?.current
    if (visible?.length === MAX_NOTIFICATIONS && visible.some((item) => item.status === 'unread')) {
      await fetchNotifications()
    }
  }, [markCurrentItemsRead, liveItemsRef, fetchNotifications])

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
    recordOptimisticNotification,
    lastIdRef,
    seenIdsRef,
    setNotifications,
    triggerPulse,
    dispatchNotifications,
  }
}
