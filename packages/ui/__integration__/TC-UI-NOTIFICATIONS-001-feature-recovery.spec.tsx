/** @jest-environment jsdom */

import type { ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { registerNotificationHandlers } from '@open-mercato/shared/lib/notifications/handler-registry'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from '../src/backend/injection/useAppEvent'
import { apiFetch } from '../src/backend/utils/api'
import {
  __resetNotificationDispatcherForTests,
  subscribeNotificationEffects,
} from '../src/backend/notifications/NotificationDispatcher'
import { useNotificationHandlerFeatures } from '../src/backend/notifications/useNotificationHandlerFeatures'
import { useNotificationsPoll } from '../src/backend/notifications/useNotificationsPoll'
import { useNotificationsSse } from '../src/backend/notifications/useNotificationsSse'

jest.mock('../src/backend/utils/api', () => ({ apiFetch: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const mockApiFetch = jest.mocked(apiFetch)
const permittedFeature = 'example.notifications.view'
const deniedFeature = 'restricted.notifications.view'
const notification: NotificationDto = {
  id: 'recovery-notification',
  type: 'example.recovery',
  title: 'Recovery fixture',
  status: 'unread',
  severity: 'info',
  actions: [],
  createdAt: '2026-01-01T00:00:00.000Z',
}

beforeEach(() => {
  jest.useFakeTimers()
  mockApiFetch.mockReset()
  __resetNotificationDispatcherForTests()
  registerNotificationHandlers([])
})

afterEach(() => {
  registerNotificationHandlers([])
  __resetNotificationDispatcherForTests()
  jest.restoreAllMocks()
  jest.useRealTimers()
})

it.each([
  ['poll', useNotificationsPoll],
  ['SSE', useNotificationsSse],
] as const)('%s recovers real gated handlers without repeating completed effects', async (_transport, useNotifications) => {
  const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  const gated = jest.fn()
  const denied = jest.fn()
  const ungated = jest.fn()
  const listener = jest.fn()
  const reportError = jest.fn()
  const unregisterReporter = registerTelemetryErrorReporter(reportError)
  const failure = new TypeError('Failed to fetch')
  let featureRequests = 0
  registerNotificationHandlers([{
    moduleId: 'example',
    handlers: [
      { id: 'gated', notificationType: notification.type, features: [permittedFeature], handle: gated },
      { id: 'denied', notificationType: notification.type, features: [deniedFeature], handle: denied },
      { id: 'ungated', notificationType: notification.type, handle: ungated },
    ],
  }])
  const unsubscribe = subscribeNotificationEffects(notification.type, listener)
  mockApiFetch.mockImplementation(async (url, init) => {
    if (url === '/api/auth/feature-check') {
      featureRequests += 1
      expect(JSON.parse(String(init?.body))).toEqual({ features: [permittedFeature, deniedFeature] })
      if (featureRequests === 1) throw failure
      if (featureRequests === 2) return new Response('{}', { status: 503 })
      return new Response(JSON.stringify({ granted: ['example.notifications.*'] }))
    }
    if (url === '/api/notifications/unread-count') {
      return new Response(JSON.stringify({ unreadCount: 1 }))
    }
    expect(url).toBe('/api/notifications?pageSize=50')
    return new Response(JSON.stringify({ items: [notification] }))
  })

  const { unmount } = renderHook(useNotifications, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nProvider locale="en" dict={{}}>{children}</I18nProvider>
    ),
  })
  try {
    await act(async () => {})
    expect(gated).not.toHaveBeenCalled()
    expect(denied).not.toHaveBeenCalled()
    expect(ungated).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'notifications',
      code: 'notifications.feature_lookup_failed',
    })

    await act(async () => {
      online.mockReturnValue(true)
      window.dispatchEvent(new Event('online'))
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: { id: BRIDGE_RECONNECTED_EVENT_ID },
      }))
    })
    expect(featureRequests).toBe(2)
    expect(gated).not.toHaveBeenCalled()

    await act(async () => { jest.advanceTimersByTime(1000) })
    expect(featureRequests).toBe(3)
    await act(async () => { jest.advanceTimersByTime(4000) })
    expect(gated).toHaveBeenCalledTimes(1)
    expect(gated).toHaveBeenCalledWith(notification, expect.objectContaining({
      features: ['example.notifications.*'],
    }))
    expect(denied).not.toHaveBeenCalled()

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: { id: BRIDGE_RECONNECTED_EVENT_ID },
      }))
      jest.advanceTimersByTime(5000)
    })
    expect(gated).toHaveBeenCalledTimes(1)
    expect(denied).not.toHaveBeenCalled()
    expect(ungated).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(featureRequests).toBe(3)
  } finally {
    unmount()
    unsubscribe()
    unregisterReporter()
  }
})

it('aborts an unfinished lookup on unmount without reporting an expected cancellation', async () => {
  registerNotificationHandlers([{
    moduleId: 'example',
    handlers: [{ id: 'gated', notificationType: notification.type, features: [permittedFeature], handle: jest.fn() }],
  }])
  const reportError = jest.fn()
  const unregisterReporter = registerTelemetryErrorReporter(reportError)
  let signal: AbortSignal | undefined
  mockApiFetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    signal = init?.signal ?? undefined
    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
  }))
  const { unmount } = renderHook(useNotificationHandlerFeatures)
  try {
    await act(async () => {})
    await act(async () => { unmount() })
    expect(signal?.aborted).toBe(true)
    await act(async () => { jest.advanceTimersByTime(60_000) })
    expect(reportError).not.toHaveBeenCalled()
    expect(mockApiFetch).toHaveBeenCalledTimes(1)
  } finally {
    unmount()
    unregisterReporter()
  }
})
