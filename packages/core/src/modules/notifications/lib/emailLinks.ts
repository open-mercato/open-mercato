import type { Notification } from '../data/entities'
import { toSafeNotificationHref } from './safeHref'

export type NotificationEmailActionLink = { id: string; label: string; href: string }

export type NotificationEmailLinks = {
  panelLink: string | null
  linkUrl: string | null
  actionLinks: NotificationEmailActionLink[]
}

type Translate = (key: string, fallback?: string) => string

export function buildNotificationPanelLink(panelUrl: string, notificationId: string): string {
  if (panelUrl.startsWith('http://') || panelUrl.startsWith('https://')) {
    const url = new URL(panelUrl)
    url.searchParams.set('notificationId', notificationId)
    return url.toString()
  }
  const separator = panelUrl.includes('?') ? '&' : '?'
  return `${panelUrl}${separator}notificationId=${encodeURIComponent(notificationId)}`
}

function resolvePanelOrigin(panelUrl: string | null): string | null {
  if (!panelUrl) return null
  try {
    return new URL(panelUrl).origin
  } catch {
    return null
  }
}

function toAbsoluteHref(href: string | null | undefined, origin: string | null): string | null {
  const safeHref = toSafeNotificationHref(href)
  return safeHref && origin ? `${origin}${safeHref}` : null
}

export function buildNotificationEmailLinks(
  notification: Pick<Notification, 'id' | 'linkHref' | 'actionData' | 'sourceEntityId'>,
  panelUrl: string | null,
  t: Translate,
): NotificationEmailLinks {
  const origin = resolvePanelOrigin(panelUrl)
  const actionLinks = (notification.actionData?.actions ?? []).flatMap((action) => {
    const href = action.href && notification.sourceEntityId
      ? action.href.replace('{sourceEntityId}', notification.sourceEntityId)
      : action.href
    const absoluteHref = toAbsoluteHref(href, origin)
    if (!absoluteHref) return []
    return [{
      id: action.id,
      label: action.labelKey ? t(action.labelKey, action.label) : action.label,
      href: absoluteHref,
    }]
  })
  return {
    panelLink: panelUrl ? buildNotificationPanelLink(panelUrl, notification.id) : null,
    linkUrl: toAbsoluteHref(notification.linkHref, origin),
    actionLinks,
  }
}
