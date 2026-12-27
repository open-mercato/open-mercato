/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import ConnectGoogleCalendarWidget from '../widget.client'

const mockConnect = jest.fn()
const mockTranslate = (_key: string, fallback?: string, params?: Record<string, string>) => {
  const template = fallback ?? _key
  return template.replace(/\{(\w+)\}/g, (match, name: string) => params?.[name] ?? match)
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/use-connect-channel', () => ({
  useConnectChannel: (opts: unknown) => ({
    connect: () => mockConnect(opts),
    pending: false,
  }),
}))

describe('ConnectGoogleCalendarWidget at calendar_sync:providers:connect', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders nothing when another provider is selected', () => {
    const { container } = render(
      <ConnectGoogleCalendarWidget
        context={{
          providerKey: 'microsoft_calendar',
          mode: 'connect',
          returnUrl: '/backend/profile/calendar-sync',
          availability: 'ready',
        }}
        data={{}}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('explains primary calendar, sharing default, and separate Gmail access and passes reconnectChannelId on reconnect', () => {
    render(
      <ConnectGoogleCalendarWidget
        context={{
          providerKey: 'google_calendar',
          mode: 'reconnect',
          reconnectChannelId: 'ch-123',
          accountIdentifier: 'alex@example.org',
          returnUrl: '/backend/profile/calendar-sync',
          availability: 'ready',
          onCancel: jest.fn(),
        }}
        data={{}}
      />,
    )

    expect(screen.getByText('Google Calendar · Primary calendar')).toBeTruthy()
    expect(
      screen.getByText(/Teammates see Busy for external calendar events by default until you enable "Share event details" in settings\./i),
    ).toBeTruthy()
    expect(screen.getByText(/Gmail access is separate/i)).toBeTruthy()
    expect(screen.getByText(/alex@example\.org/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))
    expect(mockConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerKey: 'google_calendar',
        returnUrl: '/backend/profile/calendar-sync',
        reconnectChannelId: 'ch-123',
        loginHint: 'alex@example.org',
      }),
    )
  })

  it('shows disabled Continue with Google and access explanation when forbidden', () => {
    render(
      <ConnectGoogleCalendarWidget
        context={{
          providerKey: 'google_calendar',
          mode: 'connect',
          returnUrl: '/backend/profile/calendar-sync',
          availability: 'forbidden',
        }}
        data={{}}
      />,
    )

    expect((screen.getByRole('button', { name: 'Continue with Google' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/do not have permission/i)).toBeTruthy()
  })

  it('shows integration setup link only for authorized admins when setup_required', () => {
    const { rerender } = render(
      <ConnectGoogleCalendarWidget
        context={{
          providerKey: 'google_calendar',
          mode: 'connect',
          returnUrl: '/backend/profile/calendar-sync',
          availability: 'setup_required',
          canOpenIntegrationSetup: false,
        }}
        data={{}}
      />,
    )
    expect((screen.getByRole('button', { name: 'Continue with Google' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('link', { name: /integration setup/i })).toBeNull()

    rerender(
      <ConnectGoogleCalendarWidget
        context={{
          providerKey: 'google_calendar',
          mode: 'connect',
          returnUrl: '/backend/profile/calendar-sync',
          availability: 'setup_required',
          canOpenIntegrationSetup: true,
          integrationSetupHref: '/backend/integrations/channel_google_calendar',
        }}
        data={{}}
      />,
    )
    const link = screen.getByRole('link', { name: /integration setup/i })
    expect(link.getAttribute('href')).toBe('/backend/integrations/channel_google_calendar')
  })
})
