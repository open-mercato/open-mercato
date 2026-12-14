import { flash, type FlashKind } from '@open-mercato/ui/backend/FlashMessages'
import {
  getNotificationHandlerEntries,
} from '@open-mercato/shared/lib/notifications/handler-registry'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import type {
  NotificationHandler,
  NotificationHandlerContext,
  NotificationHandlerPopupOptions,
  NotificationHandlerToastOptions,
} from '@open-mercato/shared/modules/notifications/handler'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { isSafeNotificationHref } from '@open-mercato/shared/modules/notifications/safeHref'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { localizeNotificationCopy } from './localizeNotification'

const logger = createLogger('ui').child({ component: 'notifications' })

type RuntimeContext = {
  userId?: string
  features: string[]
  featuresPending?: boolean
  currentPath: string
  t?: (key: string, fallback?: string) => string
  refreshNotifications: () => void
  navigate: (href: string) => void
  markAsRead: (notificationId: string) => Promise<void>
  dismiss: (notificationId: string) => Promise<void>
}

type NotificationEffectListener = {
  id: number
  pattern: string | string[]
  effect: (notification: NotificationDto) => void
}

const DEFAULT_PRIORITY = 50
const MAX_TRACKED_IDS = 500
const RETAINED_IDS_AFTER_PRUNE = 200
const POPUP_EVENT_NAME = 'om:notifications:popup'

function toFlashKind(value: NotificationHandlerToastOptions['severity'] | NotificationHandlerPopupOptions['severity']): FlashKind {
  if (value === 'success') return 'success'
  if (value === 'warning') return 'warning'
  if (value === 'error') return 'error'
  return 'info'
}

function matchesType(pattern: string | string[], type: string): boolean {
  const patterns = Array.isArray(pattern) ? pattern : [pattern]
  return patterns.some((current) => {
    if (current === '*') return true
    if (current.endsWith('.*')) return type.startsWith(current.slice(0, -1))
    return current === type
  })
}

function matchesFeatures(required: string[] | undefined, current: string[]): boolean {
  return hasAllFeatures(current, required)
}

function buildHandlerContext(runtime: RuntimeContext): NotificationHandlerContext {
  return {
    userId: runtime.userId,
    features: runtime.features,
    currentPath: runtime.currentPath,
    t: runtime.t,
    toast(options) {
      const text = options.body ? `${options.title}: ${options.body}` : options.title
      flash(text, toFlashKind(options.severity))
    },
    popup(options) {
      if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
        window.dispatchEvent(new CustomEvent(POPUP_EVENT_NAME, { detail: options }))
      }
      const text = options.body ? `${options.title}: ${options.body}` : options.title
      flash(text, toFlashKind(options.severity))
    },
    emitEvent(eventName, detail) {
      if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return
      window.dispatchEvent(new CustomEvent(eventName, { detail }))
    },
    refreshNotifications: runtime.refreshNotifications,
    navigate(href) {
      if (!isSafeNotificationHref(href)) {
        logger.warn('Notification handler navigation ignored: href is not a same-origin path')
        return
      }
      runtime.navigate(href)
    },
    markAsRead: runtime.markAsRead,
    dismiss: runtime.dismiss,
  }
}

class NotificationDispatcher {
  private handledNotifications = new Map<string, Set<NotificationHandler> | null>()
  private handledOrder: string[] = []
  private listeners = new Map<number, NotificationEffectListener>()
  private listenerIdSeq = 1
  private debounceByHandler = new Map<string, number>()

  dispatch(notifications: NotificationDto[], runtime: RuntimeContext) {
    const entries = getNotificationHandlerEntries()
    if (notifications.length === 0 && this.listeners.size === 0) return
    const context = buildHandlerContext(runtime)
    const sortedEntries = entries
      .slice()
      .sort((a, b) => (b.handler.priority ?? DEFAULT_PRIORITY) - (a.handler.priority ?? DEFAULT_PRIORITY))

    for (const notification of notifications) {
      const previousHandlers = this.handledNotifications.get(notification.id)
      if (previousHandlers === null) continue

      let handlerRan = false
      const completedHandlers = previousHandlers ?? new Set<NotificationHandler>()
      let hadFeatureBlockedHandler = false
      const localized = localizeNotificationCopy(notification, runtime.t)

      for (const entry of sortedEntries) {
        const handler = entry.handler
        if (!matchesType(handler.notificationType, notification.type)) continue
        if (!matchesFeatures(handler.features, runtime.features)) {
          hadFeatureBlockedHandler = true
          continue
        }
        if (completedHandlers.has(handler) || this.shouldDebounce(handler, notification.id)) continue
        completedHandlers.add(handler)
        handlerRan = true
        try {
          void Promise.resolve(handler.handle(localized, context))
        } catch (error) {
          logger.error('Notification handler failed', { handlerId: handler.id, err: error })
        }
      }

      for (const listener of this.listeners.values()) {
        if (previousHandlers || !matchesType(listener.pattern, notification.type)) continue
        handlerRan = true
        try {
          listener.effect(notification)
        } catch (error) {
          logger.error('Notification effect listener failed', { err: error })
        }
      }

      if (hadFeatureBlockedHandler && runtime.featuresPending) {
        if (handlerRan || previousHandlers) this.markHandled(notification.id, completedHandlers)
      } else if (handlerRan || previousHandlers || !hadFeatureBlockedHandler) {
        this.markHandled(notification.id, null)
      }
    }
  }

  subscribe(pattern: string | string[], effect: (notification: NotificationDto) => void): () => void {
    const id = this.listenerIdSeq++
    this.listeners.set(id, { id, pattern, effect })
    return () => {
      this.listeners.delete(id)
    }
  }

  resetForTests() {
    this.handledNotifications.clear()
    this.handledOrder = []
    this.listeners.clear()
    this.listenerIdSeq = 1
    this.debounceByHandler.clear()
  }

  private shouldDebounce(handler: NotificationHandler, notificationId: string): boolean {
    if (!handler.debounceMs || handler.debounceMs <= 0) return false
    const key = `${handler.id}:${notificationId}`
    const now = Date.now()
    const previous = this.debounceByHandler.get(key)
    if (typeof previous === 'number' && now - previous < handler.debounceMs) {
      return true
    }
    this.debounceByHandler.set(key, now)
    return false
  }

  private markHandled(notificationId: string, completedHandlers: Set<NotificationHandler> | null) {
    if (!this.handledNotifications.has(notificationId)) this.handledOrder.push(notificationId)
    this.handledNotifications.set(notificationId, completedHandlers)
    if (this.handledOrder.length <= MAX_TRACKED_IDS) return
    const removeCount = this.handledOrder.length - RETAINED_IDS_AFTER_PRUNE
    const removed = this.handledOrder.splice(0, removeCount)
    for (const id of removed) {
      this.handledNotifications.delete(id)
    }
  }
}

const dispatcher = new NotificationDispatcher()

export function dispatchNotificationHandlers(
  notifications: NotificationDto[],
  runtime: RuntimeContext,
) {
  dispatcher.dispatch(notifications, runtime)
}

export function subscribeNotificationEffects(
  pattern: string | string[],
  effect: (notification: NotificationDto) => void,
): () => void {
  return dispatcher.subscribe(pattern, effect)
}

export function getRequiredNotificationHandlerFeatures(): string[] {
  const required = new Set<string>()
  const entries = getNotificationHandlerEntries()
  for (const entry of entries) {
    for (const feature of entry.handler.features ?? []) {
      if (feature && feature.trim().length > 0) {
        required.add(feature)
      }
    }
  }
  return Array.from(required)
}

export function __resetNotificationDispatcherForTests() {
  dispatcher.resetForTests()
}
