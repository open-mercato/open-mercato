"use client"
import * as React from 'react'
import { apiCall, apiCallOrThrow } from '../utils/apiCall'
import { useGuardedMutation } from '../injection/useGuardedMutation'
import { flash } from '../FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  NOTIFICATION_ACTION_ALREADY_EXECUTED_ERROR_CODE,
  type NotificationDto,
} from '@open-mercato/shared/modules/notifications/types'

const NOTIFICATION_ACTIONS_CONTEXT_ID = 'notifications-actions'

type NotificationMutationContext = {
  formId: string
  resourceKind: string
  retryLastMutation: () => Promise<boolean>
}

type RestoreNotificationResponse = {
  ok?: boolean
  status?: NotificationDto['status']
  actionTaken?: string | null
  readAt?: string | null
  actionedAt?: string | null
}

function isRestorableNotificationStatus(
  value: unknown,
): value is 'unread' | 'read' | 'actioned' {
  return value === 'unread' || value === 'read' || value === 'actioned'
}

export type NotificationDismissUndoState = {
  notification: NotificationDto
  previousStatus: 'read' | 'unread'
} | null

type SetUnreadCount = React.Dispatch<React.SetStateAction<number>>

export type NotificationActionsResult = {
  markAsRead: (id: string) => Promise<void>
  executeAction: (id: string, actionId: string) => Promise<{ href?: string }>
  dismiss: (id: string) => Promise<void>
  dismissUndo: NotificationDismissUndoState
  undoDismiss: () => Promise<void>
  markAllRead: () => Promise<void>
  markAsReadRef: React.MutableRefObject<(id: string) => Promise<void>>
  dismissRef: React.MutableRefObject<(id: string) => Promise<void>>
}

export function useNotificationActions(
  notifications: NotificationDto[],
  setNotifications: React.Dispatch<React.SetStateAction<NotificationDto[]>>,
  setUnreadCount: SetUnreadCount,
  liveItemsRef?: React.MutableRefObject<NotificationDto[]>,
): NotificationActionsResult {
  const markAsReadRef = React.useRef<(id: string) => Promise<void>>(async () => {})
  const dismissRef = React.useRef<(id: string) => Promise<void>>(async () => {})
  const localItemsRef = React.useRef(notifications)
  const notificationsRef = liveItemsRef ?? localItemsRef
  notificationsRef.current = notifications
  const [dismissUndo, setDismissUndo] = React.useState<NotificationDismissUndoState>(null)
  const dismissUndoTimerRef = React.useRef<number | null>(null)

  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation<NotificationMutationContext>({
    contextId: NOTIFICATION_ACTIONS_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const markAsRead = React.useCallback(async (id: string) => {
    const original = notificationsRef.current.find((item) => item.id === id)
    await runMutation({
      operation: () => apiCallOrThrow(`/api/notifications/${id}/read`, { method: 'PUT' }),
      context: { formId: NOTIFICATION_ACTIONS_CONTEXT_ID, resourceKind: 'notification', retryLastMutation },
      mutationPayload: { id },
    })
    const current = notificationsRef.current.find((item) => item.id === id)
    if (current?.status !== 'unread' || current.createdAt !== original?.createdAt) return
    const readAt = new Date().toISOString()
    const update = (items: NotificationDto[]) => items.map((item) =>
      item.id === id && item.status === 'unread' && item.createdAt === current.createdAt
        ? { ...item, status: 'read' as const, readAt }
        : item,
    )
    notificationsRef.current = update(notificationsRef.current)
    setNotifications(update)
    setUnreadCount((prev) => Math.max(0, prev - 1))
  }, [runMutation, retryLastMutation, setNotifications, setUnreadCount, notificationsRef])

  React.useEffect(() => {
    markAsReadRef.current = markAsRead
  }, [markAsRead])

  const executeAction = React.useCallback(async (id: string, actionId: string) => {
    const result = await runMutation({
      operation: () =>
        apiCall<{ ok?: boolean; href?: string; code?: string; error?: string }>(
          `/api/notifications/${id}/action`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-om-forbidden-redirect': '0' },
            body: JSON.stringify({ actionId }),
          },
        ),
      context: { formId: NOTIFICATION_ACTIONS_CONTEXT_ID, resourceKind: 'notification', retryLastMutation },
      mutationPayload: { id, actionId },
    })

    if (result.ok) {
      const current = notificationsRef.current.find((n) => n.id === id)
      setNotifications((prev) =>
        prev.map((n) =>
          n.id === id ? { ...n, status: 'actioned', actionTaken: actionId } : n,
        ),
      )
      setDismissUndo((prev) =>
        prev && prev.notification.id === id
          ? {
              ...prev,
              notification: {
                ...prev.notification,
                status: 'actioned',
                actionTaken: actionId,
              },
            }
          : prev,
      )
      if (current?.status === 'unread') {
        setUnreadCount((prev) => Math.max(0, prev - 1))
      }
    } else if (
      result.status === 409 &&
      result.result?.code === NOTIFICATION_ACTION_ALREADY_EXECUTED_ERROR_CODE
    ) {
      const current = notificationsRef.current.find((n) => n.id === id)
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, status: 'actioned' } : n)),
      )
      setDismissUndo((prev) =>
        prev && prev.notification.id === id
          ? {
              ...prev,
              notification: {
                ...prev.notification,
                status: 'actioned',
              },
            }
          : prev,
      )
      if (current?.status === 'unread') {
        setUnreadCount((prev) => Math.max(0, prev - 1))
      }
    } else {
      const serverError = result.result?.error
      const hasCodedError = typeof result.result?.code === 'string' && result.result.code.length > 0
      flash(
        hasCodedError && typeof serverError === 'string' && serverError.length > 0
          ? serverError
          : t('notifications.error.action', 'Failed to execute action'),
        'error',
      )
    }

    return { href: result.result?.href }
  }, [runMutation, retryLastMutation, setNotifications, setUnreadCount, notificationsRef, t])

  const dismiss = React.useCallback(
    async (id: string) => {
      await runMutation({
        operation: () => apiCallOrThrow(`/api/notifications/${id}/dismiss`, { method: 'PUT' }),
        context: { formId: NOTIFICATION_ACTIONS_CONTEXT_ID, resourceKind: 'notification', retryLastMutation },
        mutationPayload: { id },
      })
      const notification = notifications.find((n) => n.id === id)
      setNotifications((prev) => prev.filter((n) => n.id !== id))
      if (notification?.status === 'unread') {
        setUnreadCount((prev) => Math.max(0, prev - 1))
      }
      if (notification) {
        const previousStatus = notification.status === 'unread' ? 'unread' : 'read'
        setDismissUndo({ notification, previousStatus })
        if (dismissUndoTimerRef.current) {
          window.clearTimeout(dismissUndoTimerRef.current)
        }
        dismissUndoTimerRef.current = window.setTimeout(() => {
          setDismissUndo(null)
        }, 6000)
      }
    },
    [notifications, setNotifications, setUnreadCount, runMutation, retryLastMutation],
  )

  React.useEffect(() => {
    dismissRef.current = dismiss
  }, [dismiss])

  const undoDismiss = React.useCallback(async () => {
    if (!dismissUndo) return
    const restoreCall = await runMutation({
      operation: () =>
        apiCallOrThrow<RestoreNotificationResponse>(
          `/api/notifications/${dismissUndo.notification.id}/restore`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status: dismissUndo.previousStatus }),
          },
        ),
      context: { formId: NOTIFICATION_ACTIONS_CONTEXT_ID, resourceKind: 'notification', retryLastMutation },
      mutationPayload: { id: dismissUndo.notification.id, status: dismissUndo.previousStatus },
    })

    const serverPayload = restoreCall?.result
    const restoredStatus: 'unread' | 'read' | 'actioned' =
      isRestorableNotificationStatus(serverPayload?.status)
        ? serverPayload.status
        : dismissUndo.notification.status === 'actioned'
          ? 'actioned'
          : dismissUndo.previousStatus
    const restoredActionTaken =
      serverPayload?.actionTaken !== undefined
        ? serverPayload.actionTaken
        : dismissUndo.notification.actionTaken
    const restoredReadAt =
      serverPayload?.readAt !== undefined
        ? serverPayload.readAt
        : restoredStatus === 'unread'
          ? null
          : dismissUndo.notification.readAt ?? new Date().toISOString()

    setNotifications((prev) => {
      const next = [
        {
          ...dismissUndo.notification,
          status: restoredStatus,
          actionTaken: restoredActionTaken,
          readAt: restoredReadAt,
        },
        ...prev.filter((n) => n.id !== dismissUndo.notification.id),
      ]
      return next.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
    })

    if (restoredStatus === 'unread') {
      setUnreadCount((prev) => prev + 1)
    }

    if (dismissUndoTimerRef.current) {
      window.clearTimeout(dismissUndoTimerRef.current)
    }
    setDismissUndo(null)
  }, [dismissUndo, setNotifications, setUnreadCount, runMutation, retryLastMutation])

  const markAllRead = React.useCallback(async () => {
    const submitted = new Map(notificationsRef.current.map((item) => [item.id, item.createdAt]))
    await runMutation({
      operation: () => apiCallOrThrow('/api/notifications/mark-all-read', { method: 'PUT' }),
      context: { formId: NOTIFICATION_ACTIONS_CONTEXT_ID, resourceKind: 'notification', retryLastMutation },
      mutationPayload: {},
    })
    const inBatch = (item: NotificationDto) => submitted.get(item.id) === item.createdAt
    const readAt = new Date().toISOString()
    const applyRead = (items: NotificationDto[]) =>
      items.map((item) => item.status === 'unread' && inBatch(item)
        ? { ...item, status: 'read' as const, readAt }
        : item,
      )
    notificationsRef.current = applyRead(notificationsRef.current)
    setNotifications(applyRead)
    setUnreadCount(notificationsRef.current.filter((item) => item.status === 'unread').length)
  }, [runMutation, retryLastMutation, setNotifications, setUnreadCount, notificationsRef])

  React.useEffect(() => {
    return () => {
      if (dismissUndoTimerRef.current) {
        window.clearTimeout(dismissUndoTimerRef.current)
      }
    }
  }, [])

  return {
    markAsRead,
    executeAction,
    dismiss,
    dismissUndo,
    undoDismiss,
    markAllRead,
    markAsReadRef,
    dismissRef,
  }
}
