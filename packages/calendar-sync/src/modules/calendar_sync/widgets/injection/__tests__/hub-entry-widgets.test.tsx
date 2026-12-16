/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import CalendarHeaderConnectWidget from '../calendar-header-connect/widget.client'
import calendarHeaderConnectModule from '../calendar-header-connect/widget'
import CommunicationChannelsHubLinkWidget from '../communication-channels-hub-link/widget.client'
import communicationChannelsHubLinkModule from '../communication-channels-hub-link/widget'

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

describe('Calendar Hub UMES entry-point widgets', () => {
  beforeEach(() => {
    mockApiCall.mockReset().mockResolvedValue({ ok: true, result: { items: [] } })
    mockApiCallOrThrow.mockReset().mockResolvedValue({ result: { queued: true } })
  })

  it('renders Connect calendar link to /backend/profile/calendar-sync gated by calendar_sync.connect', async () => {
    expect(calendarHeaderConnectModule.metadata.id).toBe('calendar_sync.injection.calendar-header-connect')
    expect(calendarHeaderConnectModule.metadata.features).toEqual(['calendar_sync.connect'])

    render(<CalendarHeaderConnectWidget context={{ view: 'week' }} data={{}} />)
    const link = await screen.findByRole('link', { name: 'Connect calendar' })
    expect(link.getAttribute('href')).toBe('/backend/profile/calendar-sync')
  })

  it('queues an incremental sync for the active connection', async () => {
    const updatedAt = '2026-12-16T12:00:00.000Z'
    mockApiCall.mockResolvedValue({
      ok: true,
      result: { items: [{ id: 'active-calendar', status: 'active', updatedAt }] },
    })
    render(<CalendarHeaderConnectWidget context={{ view: 'week' }} data={{}} />)
    expect(await screen.findByRole('link', { name: 'calendar_sync.hub.status.calendarConnected' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      '/api/calendar_sync/connections/run',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ id: 'active-calendar', mode: 'incremental' }) }),
      { inheritScopedHeaders: false },
    ))
  })

  it('renders single Calendar Hub notice and link on Communication Channels gated by calendar_sync.connect', () => {
    expect(communicationChannelsHubLinkModule.metadata.id).toBe(
      'calendar_sync.injection.communication-channels-hub-link',
    )
    expect(communicationChannelsHubLinkModule.metadata.features).toEqual(['calendar_sync.connect'])

    render(<CommunicationChannelsHubLinkWidget context={{ hasCalendarChannels: true }} data={{}} />)
    expect(screen.getByText('Calendar connections are managed in Calendar Hub.')).toBeTruthy()
    const links = screen.getAllByRole('link', { name: 'Open Calendar Hub' })
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute('href')).toBe('/backend/profile/calendar-sync')
  })
})
