/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import CalendarHeaderConnectWidget from '../calendar-header-connect/widget.client'
import calendarHeaderConnectModule from '../calendar-header-connect/widget'
import CommunicationChannelsHubLinkWidget from '../communication-channels-hub-link/widget.client'
import communicationChannelsHubLinkModule from '../communication-channels-hub-link/widget'

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

describe('Calendar Hub UMES entry-point widgets', () => {
  it('renders Connect calendar link to /backend/profile/calendar-sync gated by calendar_sync.connect', () => {
    expect(calendarHeaderConnectModule.metadata.id).toBe('calendar_sync.injection.calendar-header-connect')
    expect(calendarHeaderConnectModule.metadata.features).toEqual(['calendar_sync.connect'])

    render(<CalendarHeaderConnectWidget context={{ view: 'week' }} data={{}} />)
    const link = screen.getByRole('link', { name: 'Connect calendar' })
    expect(link.getAttribute('href')).toBe('/backend/profile/calendar-sync')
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
