jest.mock('../lib/deliveryState', () => ({
  deliverNotificationOnce: (_manager: unknown, _record: unknown, _channel: string, deliver: () => Promise<void>) => deliver(),
}))

import type { Notification } from '../data/entities'
import type { NotificationDeliveryConfig } from '../lib/deliveryConfig'
import type { NotificationDeliveryStrategy } from '../lib/deliveryStrategies'

const sendEmail = jest.fn()
const getNotificationDeliveryStrategies = jest.fn()
const resolveNotificationDeliveryConfig = jest.fn()
const resolveNotificationPanelUrl = jest.fn()
const findOneWithDecryption = jest.fn()
const NotificationEmail = jest.fn(() => 'notification-email')
const resolveEffectiveChannels = jest.fn()
const getNotificationType = jest.fn()
const resolveNotificationPreferenceService = jest.fn()

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}))

jest.mock('../lib/deliveryStrategies', () => ({
  getNotificationDeliveryStrategies: (...args: unknown[]) => getNotificationDeliveryStrategies(...args),
}))

jest.mock('../lib/shouldDeliver', () => ({
  resolveEffectiveChannels: (...args: unknown[]) => resolveEffectiveChannels(...args),
}))

jest.mock('../lib/notification-type-registry', () => ({
  getNotificationType: (...args: unknown[]) => getNotificationType(...args),
}))

jest.mock('../lib/typeOverrides', () => ({
  getNotificationTypeOverrides: async () => new Map(),
}))

jest.mock('../lib/notificationPreferenceService', () => ({
  resolveNotificationPreferenceService: (...args: unknown[]) => resolveNotificationPreferenceService(...args),
}))

// The real email strategy (its sendEmail + NotificationEmail deps are mocked above), so tests that
// exercise email register it exactly like bootstrap would.
import { emailDeliveryStrategy } from '../lib/strategies/email-delivery-strategy'

jest.mock('../lib/deliveryConfig', () => ({
  DEFAULT_NOTIFICATION_DELIVERY_CONFIG: {
    panelPath: '/backend/notifications',
    strategies: {
      database: { enabled: true },
      email: { enabled: true },
      custom: {},
    },
  },
  resolveNotificationDeliveryConfig: (...args: unknown[]) => resolveNotificationDeliveryConfig(...args),
  resolveNotificationPanelUrl: (...args: unknown[]) => resolveNotificationPanelUrl(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/shared/lib/i18n/translate', () => ({
  createFallbackTranslator: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('../emails/NotificationEmail', () => ({
  __esModule: true,
  default: (...args: unknown[]) => NotificationEmail(...args),
}))

describe('deliver notification subscriber', () => {
  const notification: Notification = {
    id: '32e22a6e-7aa9-4f3b-8a7b-42c2d1223a5f',
    recipientUserId: '3eae68bb-1e4c-4b21-85c7-b8f5b2c22b01',
    tenantId: 'c33b6f78-8c4b-4ef4-9c54-2b64b5f5d0d0',
    organizationId: null,
    type: 'system',
    title: 'New notification',
    body: 'Check details',
    titleKey: null,
    bodyKey: null,
    titleVariables: null,
    bodyVariables: null,
    icon: null,
    severity: 'info',
    actionData: {
      actions: [{ id: 'action-1', label: 'Review' }],
      primaryActionId: 'action-1',
    },
    sourceModule: null,
    sourceEntityType: null,
    sourceEntityId: null,
    linkHref: null,
    groupKey: null,
    status: 'unread',
    readAt: null,
    actionedAt: null,
    dismissedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: null,
    actionTaken: null,
    actionResult: null,
  } as Notification

  const baseConfig: NotificationDeliveryConfig = {
    appUrl: 'https://app.example.com',
    panelPath: '/backend/notifications',
    strategies: {
      database: { enabled: true },
      email: {
        enabled: true,
        from: 'notifications@example.com',
        replyTo: 'reply@example.com',
        subjectPrefix: '[OM]',
      },
      custom: {},
    },
  }

  beforeEach(() => {
    jest.clearAllMocks()
    // These fixtures carry no `channels` snapshot, so the dispatcher recomputes the target set. Default
    // to a passthrough (every registered channel eligible) so the existing delivery assertions hold.
    resolveEffectiveChannels.mockImplementation(
      async ({ registeredChannels }: { registeredChannels: string[] }) => registeredChannels,
    )
    getNotificationType.mockReturnValue(undefined)
    resolveNotificationPreferenceService.mockReturnValue({
      isChannelEnabled: jest.fn().mockResolvedValue(true),
    })
  })

  it('skips external delivery for an existing grouped notification refreshed in place', async () => {
    const { default: handle } = await import('../subscribers/deliver-notification')
    const resolve = jest.fn()

    await handle({
      notificationId: notification.id,
      recipientUserId: notification.recipientUserId,
      tenantId: notification.tenantId,
      organizationId: null,
      refreshed: true,
    }, { resolve })

    expect(resolve).not.toHaveBeenCalled()
    expect(NotificationEmail).not.toHaveBeenCalled()
  })

  it('sends email notifications when enabled', async () => {
    resolveNotificationDeliveryConfig.mockResolvedValue(baseConfig)
    resolveNotificationPanelUrl.mockReturnValue('https://app.example.com/backend/notifications')
    getNotificationDeliveryStrategies.mockReturnValue([emailDeliveryStrategy])
    findOneWithDecryption
      .mockResolvedValueOnce(notification)
      .mockResolvedValueOnce({ id: notification.recipientUserId })
      .mockResolvedValueOnce({ email: 'user@example.com', name: 'User' })

    const em = {}

    const { default: handle } = await import('../subscribers/deliver-notification')

    await handle(
      {
        notificationId: notification.id,
        recipientUserId: notification.recipientUserId,
        tenantId: notification.tenantId,
        organizationId: null,
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          throw new Error(`Missing dependency: ${name}`)
        },
      }
    )

    expect(NotificationEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        title: notification.title,
        panelUrl: `https://app.example.com/backend/notifications?notificationId=${notification.id}`,
      })
    )
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user@example.com',
        from: baseConfig.strategies.email.from,
        replyTo: baseConfig.strategies.email.replyTo,
        subject: `${baseConfig.strategies.email.subjectPrefix} ${notification.title}`,
      })
    )
  })

  it('skips every channel when the recipient was deactivated or deleted after creation (#13980)', async () => {
    const customStrategy: NotificationDeliveryStrategy = { id: 'push', deliver: jest.fn() }
    resolveNotificationDeliveryConfig.mockResolvedValue(baseConfig)
    resolveNotificationPanelUrl.mockReturnValue('https://app.example.com/backend/notifications')
    getNotificationDeliveryStrategies.mockReturnValue([emailDeliveryStrategy, customStrategy])
    findOneWithDecryption
      .mockResolvedValueOnce(notification)
      .mockResolvedValueOnce(null)

    const { default: handle } = await import('../subscribers/deliver-notification')

    await handle(
      {
        notificationId: notification.id,
        recipientUserId: notification.recipientUserId,
        tenantId: notification.tenantId,
        organizationId: null,
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return {}
          throw new Error(`Missing dependency: ${name}`)
        },
      }
    )

    expect(findOneWithDecryption).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: notification.recipientUserId,
        tenantId: notification.tenantId,
        deletedAt: null,
        isConfirmed: true,
      }),
      undefined,
      expect.anything(),
    )
    expect(sendEmail).not.toHaveBeenCalled()
    expect(NotificationEmail).not.toHaveBeenCalled()
    expect(customStrategy.deliver).not.toHaveBeenCalled()
  })

  it('executes enabled custom delivery strategies', async () => {
    const customStrategy: NotificationDeliveryStrategy = {
      id: 'webhook',
      deliver: jest.fn(),
    }
    resolveNotificationDeliveryConfig.mockResolvedValue({
      ...baseConfig,
      strategies: {
        ...baseConfig.strategies,
        email: { enabled: false },
        custom: {
          webhook: { enabled: true, config: { url: 'https://hooks.example.com' } },
        },
      },
    })
    resolveNotificationPanelUrl.mockReturnValue('https://app.example.com/backend/notifications')
    getNotificationDeliveryStrategies.mockReturnValue([customStrategy])
    findOneWithDecryption
      .mockResolvedValueOnce(notification)
      .mockResolvedValueOnce({ id: notification.recipientUserId })
      .mockResolvedValueOnce({ email: 'user@example.com', name: 'User' })

    const em = {}

    const { default: handle } = await import('../subscribers/deliver-notification')

    await handle(
      {
        notificationId: notification.id,
        recipientUserId: notification.recipientUserId,
        tenantId: notification.tenantId,
        organizationId: null,
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          throw new Error(`Missing dependency: ${name}`)
        },
      }
    )

    expect(customStrategy.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { enabled: true, config: { url: 'https://hooks.example.com' } },
        panelLink: `https://app.example.com/backend/notifications?notificationId=${notification.id}`,
      })
    )
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('uses action href when provided instead of panelLink', async () => {
    const notificationWithActionHref: Notification = {
      ...notification,
      actionData: {
        actions: [
          { id: 'view', label: 'View Details', href: '/backend/orders/123' },
        ],
        primaryActionId: 'view',
      },
    } as Notification

    resolveNotificationDeliveryConfig.mockResolvedValue(baseConfig)
    resolveNotificationPanelUrl.mockReturnValue('https://app.example.com/backend/notifications')
    getNotificationDeliveryStrategies.mockReturnValue([emailDeliveryStrategy])
    findOneWithDecryption
      .mockResolvedValueOnce(notificationWithActionHref)
      .mockResolvedValueOnce({ id: notificationWithActionHref.recipientUserId })
      .mockResolvedValueOnce({ email: 'user@example.com', name: 'User' })

    const em = {}

    const { default: handle } = await import('../subscribers/deliver-notification')

    await handle(
      {
        notificationId: notificationWithActionHref.id,
        recipientUserId: notificationWithActionHref.recipientUserId,
        tenantId: notificationWithActionHref.tenantId,
        organizationId: null,
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          throw new Error(`Missing dependency: ${name}`)
        },
      }
    )

    expect(NotificationEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        actions: [
          {
            id: 'view',
            label: 'View Details',
            href: 'https://app.example.com/backend/orders/123',
          },
        ],
      })
    )
  })

  it('falls back to panelLink when a stored action href resolves to another origin', async () => {
    const notificationWithUnsafeHref: Notification = {
      ...notification,
      actionData: {
        actions: [
          { id: 'view', label: 'View Details', href: '/\\evil.example/phish' },
        ],
        primaryActionId: 'view',
      },
    } as Notification

    resolveNotificationDeliveryConfig.mockResolvedValue(baseConfig)
    resolveNotificationPanelUrl.mockReturnValue('https://app.example.com/backend/notifications')
    getNotificationDeliveryStrategies.mockReturnValue([emailDeliveryStrategy])
    findOneWithDecryption
      .mockResolvedValueOnce(notificationWithUnsafeHref)
      .mockResolvedValueOnce({ id: notificationWithUnsafeHref.recipientUserId })
      .mockResolvedValueOnce({ email: 'user@example.com', name: 'User' })

    const em = {}

    const { default: handle } = await import('../subscribers/deliver-notification')

    await handle(
      {
        notificationId: notificationWithUnsafeHref.id,
        recipientUserId: notificationWithUnsafeHref.recipientUserId,
        tenantId: notificationWithUnsafeHref.tenantId,
        organizationId: null,
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          throw new Error(`Missing dependency: ${name}`)
        },
      }
    )

    expect(NotificationEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        actions: [
          {
            id: 'view',
            label: 'View Details',
            href: `https://app.example.com/backend/notifications?notificationId=${notificationWithUnsafeHref.id}`,
          },
        ],
      })
    )
  })

  it('returns null when appUrl is missing', async () => {
    const configWithoutAppUrl: NotificationDeliveryConfig = {
      panelPath: '/backend/notifications',
      strategies: {
        database: { enabled: true },
        email: { enabled: true },
        custom: {},
      },
    }

    resolveNotificationDeliveryConfig.mockResolvedValue(configWithoutAppUrl)
    resolveNotificationPanelUrl.mockReturnValue(null)
    getNotificationDeliveryStrategies.mockReturnValue([emailDeliveryStrategy])
    findOneWithDecryption
      .mockResolvedValueOnce(notification)
      .mockResolvedValueOnce({ id: notification.recipientUserId })
      .mockResolvedValueOnce({ email: 'user@example.com', name: 'User' })

    const em = {}

    const { default: handle } = await import('../subscribers/deliver-notification')

    await handle(
      {
        notificationId: notification.id,
        recipientUserId: notification.recipientUserId,
        tenantId: notification.tenantId,
        organizationId: null,
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          throw new Error(`Missing dependency: ${name}`)
        },
      }
    )

    // Email should not be sent when panelUrl is null
    expect(sendEmail).not.toHaveBeenCalled()
  })
})
