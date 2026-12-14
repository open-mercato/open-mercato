import type { NotificationAction } from '@open-mercato/shared/modules/notifications/types'

export function isSafeNotificationHref(href: string): boolean {
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\') || /[\u0000-\u001f\u007f]/.test(href)) return false
  try {
    return new URL(href, 'https://notification.invalid').origin === 'https://notification.invalid'
  } catch {
    return false
  }
}

export function resolveNotificationActionHref(
  href: string | undefined | null,
  sourceEntityId: string | undefined | null,
): string | undefined {
  return href?.replace('{sourceEntityId}', sourceEntityId ?? '') ?? undefined
}

export function assertSafeNotificationHref(href: string | undefined | null): string | undefined {
  if (href == null) {
    return undefined
  }

  if (!isSafeNotificationHref(href)) {
    throw new Error('Notification href must be a same-origin relative path starting with /')
  }

  return href
}

export function sanitizeNotificationActions(
  actions: NotificationAction[] | undefined
): NotificationAction[] | undefined {
  if (!actions) {
    return undefined
  }

  return actions.map((action) => (
    action.href ? { ...action, href: assertSafeNotificationHref(action.href) } : action
  ))
}
