import type { Notification } from '../../data/entities'
import { buildNotificationEmailLinks, buildNotificationPanelLink } from '../emailLinks'

const translate = (key: string, fallback?: string) => (key === 'orders.actions.view' ? 'View order' : fallback ?? key)

function buildNotification(overrides: Partial<Notification> = {}) {
  return {
    id: 'n-1',
    linkHref: null,
    actionData: null,
    sourceEntityId: null,
    ...overrides,
  } as Pick<Notification, 'id' | 'linkHref' | 'actionData' | 'sourceEntityId'>
}

describe('buildNotificationPanelLink', () => {
  it('appends the notification id to an absolute panel URL', () => {
    expect(buildNotificationPanelLink('https://app.example.com/backend/notifications', 'n-1'))
      .toBe('https://app.example.com/backend/notifications?notificationId=n-1')
  })

  it('keeps existing query parameters of a relative panel URL', () => {
    expect(buildNotificationPanelLink('/inbox?tab=all', 'n 1')).toBe('/inbox?tab=all&notificationId=n%201')
  })
})

describe('buildNotificationEmailLinks', () => {
  const panelUrl = 'https://app.example.com/backend/notifications'

  it('makes the notification linkHref absolute on the panel origin', () => {
    const links = buildNotificationEmailLinks(buildNotification({ linkHref: '/backend/sales/orders/o-1' }), panelUrl, translate)
    expect(links.linkUrl).toBe('https://app.example.com/backend/sales/orders/o-1')
    expect(links.panelLink).toBe('https://app.example.com/backend/notifications?notificationId=n-1')
  })

  it('honours a custom panel path from config', () => {
    const links = buildNotificationEmailLinks(
      buildNotification({ linkHref: '/backend/sales/orders/o-1' }),
      'https://crm.example.com/backend/my-inbox',
      translate,
    )
    expect(links.panelLink).toBe('https://crm.example.com/backend/my-inbox?notificationId=n-1')
    expect(links.linkUrl).toBe('https://crm.example.com/backend/sales/orders/o-1')
  })

  it('returns no notification link when linkHref is missing or unsafe', () => {
    expect(buildNotificationEmailLinks(buildNotification(), panelUrl, translate).linkUrl).toBeNull()
    expect(buildNotificationEmailLinks(buildNotification({ linkHref: '/\\evil.example/phish' }), panelUrl, translate).linkUrl).toBeNull()
    expect(buildNotificationEmailLinks(buildNotification({ linkHref: 'https://evil.example' }), panelUrl, translate).linkUrl).toBeNull()
  })

  it('keeps href actions, resolves sourceEntityId and drops command and unsafe actions', () => {
    const links = buildNotificationEmailLinks(
      buildNotification({
        sourceEntityId: 'o-1',
        actionData: {
          actions: [
            { id: 'view', label: 'View', labelKey: 'orders.actions.view', href: '/backend/sales/orders/{sourceEntityId}' },
            { id: 'approve', label: 'Approve', commandId: 'orders.approve' },
            { id: 'phish', label: 'Phish', href: '/\\evil.example/phish' },
          ],
        },
      }),
      panelUrl,
      translate,
    )
    expect(links.actionLinks).toEqual([
      { id: 'view', label: 'View order', href: 'https://app.example.com/backend/sales/orders/o-1' },
    ])
  })

  it('returns no links when the panel URL cannot be resolved', () => {
    const links = buildNotificationEmailLinks(
      buildNotification({ linkHref: '/backend/sales/orders/o-1', actionData: { actions: [{ id: 'view', label: 'View', href: '/backend/x' }] } }),
      null,
      translate,
    )
    expect(links).toEqual({ panelLink: null, linkUrl: null, actionLinks: [] })
  })
})
