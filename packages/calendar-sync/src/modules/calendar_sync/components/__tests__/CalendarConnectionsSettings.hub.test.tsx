/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CalendarConnectionsSettings } from '../CalendarConnectionsSettings'
import messages from '../../i18n/en.json'

let currentSearchParams = new URLSearchParams()
let mockGrantedFeatures: string[] = [
  'calendar_sync.connect',
  'communication_channels.connect_user_channel',
]
const routerMock = { replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }
const mockReadApiResultOrThrow = jest.fn()
const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockFlash = jest.fn()
const mockTrigger = jest.fn()
const mockConfirm = jest.fn()
const mockConnect = jest.fn()
const mockTranslate = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
  const template = (_key.startsWith('calendar_sync.setupErrors.')
    ? messages[_key as keyof typeof messages]
    : undefined) ?? fallback ?? _key
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params && params[name] !== undefined ? String(params[name]) : match,
  )
}
const mockEmptyWidgets: unknown[] = []

jest.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  useSearchParams: () => currentSearchParams,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    isLoading: false,
    payload: { grantedFeatures: mockGrantedFeatures },
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  getCurrentOrganizationScopeVersion: () => 1,
  subscribeOrganizationScopeChanged: () => () => {},
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, op: () => Promise<unknown>) => op(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ context }: { context: { providerKey: string; onCancel?: () => void } }) => (
    <div data-testid={`injected-widget-${context.providerKey}`}>
      <button type="button" onClick={context.onCancel}>Cancel injected</button>
    </div>
  ),
  useInjectionWidgets: () => ({ widgets: mockEmptyWidgets, loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: mockTrigger }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/use-connect-channel', () => ({
  useConnectChannel: (opts: unknown) => ({
    connect: () => mockConnect(opts),
    pending: false,
  }),
}))

function mockEndpoints(config: {
  connections?: unknown[]
  setups?: unknown[]
  orgRequired?: unknown[]
  providers?: unknown[]
}) {
  mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
    if (url === '/api/calendar_sync/connections') {
      return { items: config.connections ?? [], automaticSyncAvailable: true }
    }
    if (url === '/api/calendar_sync/setups') {
      return {
        setups: config.setups ?? [],
        organizationRequiredConnections: config.orgRequired ?? [],
      }
    }
    if (url === '/api/calendar_sync/providers') {
      return { items: config.providers ?? [] }
    }
    throw new Error(`Unexpected url ${url}`)
  })
}

const GOOGLE_PROVIDER = {
  providerKey: 'google_calendar',
  suiteLabelKey: 'channel_google_calendar.suiteLabel',
  labelKey: 'channel_google_calendar.label',
  integrationId: 'channel_google_calendar',
  availability: 'ready' as const,
}

describe('CalendarConnectionsSettings — Calendar Hub flows', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    currentSearchParams = new URLSearchParams()
    mockGrantedFeatures = ['calendar_sync.connect', 'communication_channels.connect_user_channel']
    mockTrigger.mockResolvedValue({ ok: true })
    mockConfirm.mockResolvedValue(true)
    mockApiCall.mockResolvedValue({ ok: true, status: 204, result: null })
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })
  })

  it('distinguishes fetch failure with Retry, no installed providers, and no accounts', async () => {
    mockReadApiResultOrThrow.mockRejectedValueOnce(new Error('boom'))
    render(<CalendarConnectionsSettings />)
    expect(await screen.findByText('Failed to load calendar sync connections.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()

    mockEndpoints({ providers: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('calendar-hub-no-providers')).toBeTruthy()
    expect(screen.getByText('No calendar providers available')).toBeTruthy()
  })

  it('opens provider selection -> consent flow for first-time connect without Gmail', async () => {
    mockEndpoints({ providers: [GOOGLE_PROVIDER] })
    render(<CalendarConnectionsSettings />)

    const connectBtn = await screen.findByRole('button', { name: /Connect calendar/i })
    fireEvent.click(connectBtn)

    expect(await screen.findByTestId('calendar-provider-picker-dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Select /i }))

    expect(await screen.findByTestId('calendar-provider-consent-dialog')).toBeTruthy()
    expect(
      screen.getByText(/Teammates see Busy for external calendar events by default until you enable "Share event details" in settings\./i),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Continue with/i }))

    await waitFor(() =>
      expect(mockConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          providerKey: 'google_calendar',
          returnUrl: '/backend/profile/calendar-sync',
        }),
      ),
    )
  })

  it('groups by channelId preferring provisioned connections over stale setup rows and keeps Connect calendar available', async () => {
    mockEndpoints({
      connections: [
        {
          id: 'conn-1',
          channelId: 'ch-1',
          providerKey: 'google_calendar',
          providerLabelKey: 'channel_google_calendar.label',
          providerSuiteLabelKey: 'channel_google_calendar.suiteLabel',
          providerAvailable: true,
          accountIdentifier: 'alex@example.org',
          externalCalendarId: 'alex@example.org',
          status: 'active',
          shareEventDetails: false,
          importInteractionType: 'meeting',
          pushDefaultEnabled: true,
          notifyAttendeesDefault: true,
          lastFullSyncAt: null,
          lastIncrementalSyncAt: '2026-12-15T10:00:00.000Z',
          lastError: null,
          notificationsActive: true,
          inboundFailuresSinceFullSync: 0,
          privacyChangedKeptCount: 0,
          updatedAt: '2026-12-15T10:00:00.000Z',
        },
      ],
      setups: [
        {
          channelId: 'ch-1',
          providerKey: 'google_calendar',
          providerLabelKey: 'channel_google_calendar.label',
          attempts: 1,
          lastAttemptAt: null,
          lastError: null,
          retryAfterAt: null,
          state: 'setting_up',
        },
      ],
      providers: [GOOGLE_PROVIDER],
    })

    render(<CalendarConnectionsSettings />)
    expect(await screen.findByTestId('calendar-connection-card-conn-1')).toBeTruthy()
    expect(screen.queryByTestId('calendar-setup-card-ch-1')).toBeNull()
    expect(screen.getByRole('button', { name: /Connect calendar/i })).toBeTruthy()
    expect(screen.getByTestId('calendar-provider-row-google_calendar')).toBeTruthy()
  })

  it('handles denied OAuth return with Try again without creating any row', async () => {
    currentSearchParams = new URLSearchParams('oauth=error&code=access_denied&provider=google_calendar')
    mockEndpoints({ providers: [GOOGLE_PROVIDER] })
    render(<CalendarConnectionsSettings />)

    const banner = await screen.findByTestId('calendar-hub-oauth-banner')
    expect(banner.textContent).toContain('Calendar access was canceled. No account was connected.')
    expect(routerMock.replace).toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('calendar-provider-consent-dialog')).toBeTruthy()
  })

  it('keeps unsaved sharing preferences and continues polling after a failed refresh', async () => {
    jest.useFakeTimers()
    try {
      currentSearchParams = new URLSearchParams('oauth=connected&channelId=pending')
      mockEndpoints({
        connections: [{
          id: 'existing', channelId: 'other', providerKey: 'fixture', providerLabelKey: 'Calendar',
          status: 'active', shareEventDetails: true, importInteractionType: 'meeting', pushDefaultEnabled: true,
          notifyAttendeesDefault: false, updatedAt: '2026-12-15T10:00:00.000Z',
        }],
      })
      render(<CalendarConnectionsSettings />)
      const sharing = await screen.findByRole('switch', { name: /Share event details/ })
      fireEvent.click(sharing)
      expect(sharing.getAttribute('aria-checked')).toBe('false')
      const previousReads = mockReadApiResultOrThrow.mock.calls.length
      mockReadApiResultOrThrow.mockRejectedValueOnce(new Error('temporary'))
      await act(async () => { jest.advanceTimersByTime(2_000) })
      await act(async () => { jest.advanceTimersByTime(2_000) })
      expect(mockReadApiResultOrThrow.mock.calls.length).toBeGreaterThanOrEqual(previousReads + 6)
      expect(sharing.getAttribute('aria-checked')).toBe('false')
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows Finishing setup on oauth=connected return and bounds polling to 30 seconds before offering Refresh', async () => {
    jest.useFakeTimers()
    try {
      currentSearchParams = new URLSearchParams('oauth=connected&provider=google_calendar&channelId=ch-pending')
      mockEndpoints({
        connections: [],
        setups: [
          {
            channelId: 'ch-pending',
            providerKey: 'google_calendar',
            providerLabelKey: 'channel_google_calendar.label',
            attempts: 0,
            lastAttemptAt: null,
            lastError: null,
            retryAfterAt: null,
            state: 'setting_up',
          },
        ],
        providers: [GOOGLE_PROVIDER],
      })

      render(<CalendarConnectionsSettings />)
      const banner = await screen.findByTestId('calendar-hub-finishing-setup')
      expect(banner.textContent).toContain('Finishing calendar setup…')

      await act(async () => {
        jest.advanceTimersByTime(32_000)
      })

      await waitFor(() => {
        expect(screen.getByTestId('calendar-hub-finishing-setup').textContent).toContain(
          'Setup is still finishing. Select Refresh to check again.',
        )
      })
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy()
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows a recorded setup failure before the retry limit and lets the user retry', async () => {
    currentSearchParams = new URLSearchParams('oauth=connected&provider=example_calendar&channelId=ch-pending')
    mockEndpoints({
      setups: [{
        channelId: 'ch-pending',
        providerKey: 'example_calendar',
        providerLabelKey: 'Example Calendar',
        attempts: 1,
        lastAttemptAt: '2026-12-15T10:00:00.000Z',
        lastError: 'calendar_provider_unavailable',
        retryAfterAt: null,
        state: 'setting_up',
      }],
    })

    render(<CalendarConnectionsSettings />)
    expect(await screen.findByText('The calendar provider is temporarily unavailable. Try again in a few minutes.')).toBeTruthy()
    expect(screen.getByText('Setup failed')).toBeTruthy()
    expect(screen.queryByTestId('calendar-hub-finishing-setup')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry setup' }))
    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      '/api/calendar_sync/setups/retry',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ channelId: 'ch-pending' }) }),
    ))
  })

  it('supports Reconnect on expired accounts and confirmed Disconnect calling DELETE channel', async () => {
    mockEndpoints({
      connections: [
        {
          id: 'conn-reauth',
          channelId: 'ch-reauth',
          providerKey: 'google_calendar',
          providerLabelKey: 'channel_google_calendar.label',
          providerSuiteLabelKey: 'channel_google_calendar.suiteLabel',
          providerAvailable: true,
          accountIdentifier: 'alex@example.org',
          externalCalendarId: 'alex@example.org',
          status: 'requires_reauth',
          shareEventDetails: false,
          importInteractionType: 'meeting',
          pushDefaultEnabled: true,
          notifyAttendeesDefault: true,
          lastFullSyncAt: null,
          lastIncrementalSyncAt: null,
          lastError: 'requires_reauth',
          notificationsActive: false,
          inboundFailuresSinceFullSync: 0,
          privacyChangedKeptCount: 0,
          updatedAt: '2026-12-15T10:00:00.000Z',
        },
      ],
      providers: [GOOGLE_PROVIDER],
    })

    render(<CalendarConnectionsSettings />)
    const card = await screen.findByTestId('calendar-connection-card-conn-reauth')
    expect((screen.getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Full resync' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(await screen.findByTestId('calendar-provider-consent-dialog')).toBeTruthy()
    expect(
      screen.getByText(/Teammates see Busy for external calendar events by default until you enable "Share event details" in settings\./i),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Continue with/i }))
    await waitFor(() =>
      expect(mockConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          providerKey: 'google_calendar',
          reconnectChannelId: 'ch-reauth',
          loginHint: 'alex@example.org',
          returnUrl: '/backend/profile/calendar-sync',
        }),
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(card).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    const disconnectDialog = await screen.findByTestId('calendar-disconnect-dialog')
    expect(disconnectDialog.textContent).toContain('alex@example.org')
    expect(disconnectDialog.textContent).toMatch(/Saved CRM interactions/i)

    const confirmDisconnectButtons = screen.getAllByRole('button', { name: 'Disconnect' })
    fireEvent.click(confirmDisconnectButtons[confirmDisconnectButtons.length - 1])

    await waitFor(() =>
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/communication_channels/channels/ch-reauth',
        { method: 'DELETE' },
      ),
    )
  })

  it('retains previously connected accounts with Unavailable status when their provider is disabled', async () => {
    mockEndpoints({
      connections: [
        {
          id: 'conn-disabled',
          channelId: 'ch-disabled',
          providerKey: 'google_calendar',
          providerLabelKey: 'channel_google_calendar.label',
          providerSuiteLabelKey: 'channel_google_calendar.suiteLabel',
          providerAvailable: false,
          accountIdentifier: 'alex@example.org',
          externalCalendarId: 'alex@example.org',
          status: 'active',
          shareEventDetails: false,
          importInteractionType: 'meeting',
          pushDefaultEnabled: true,
          notifyAttendeesDefault: true,
          lastFullSyncAt: null,
          lastIncrementalSyncAt: null,
          lastError: null,
          notificationsActive: false,
          inboundFailuresSinceFullSync: 0,
          privacyChangedKeptCount: 0,
          updatedAt: '2026-12-15T10:00:00.000Z',
        },
      ],
      providers: [],
    })

    render(<CalendarConnectionsSettings />)
    const card = await screen.findByTestId('calendar-connection-card-conn-disabled')
    expect(card.textContent).toContain('Unavailable')
    expect((screen.getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
