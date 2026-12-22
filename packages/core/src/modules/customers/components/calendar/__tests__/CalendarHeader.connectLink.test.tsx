/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { CalendarHeader } from '../CalendarHeader'

const capturedSpots: Array<{ spotId: string; context?: Record<string, unknown> }> = []
const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ spotId, context }: { spotId: string; context?: Record<string, unknown> }) => {
    capturedSpots.push({ spotId, context })
    return <div data-testid={`spot-${spotId}`} />
  },
}))

describe('CalendarHeader — header actions injection spot', () => {
  beforeEach(() => {
    capturedSpots.length = 0
  })

  it('renders the calendar:customers.header-actions spot beside New event', () => {
    render(
      <CalendarHeader
        view="week"
        anchor={new Date('2026-12-16T10:00:00Z')}
        onNewEvent={jest.fn()}
      />,
    )
    expect(screen.getByTestId('spot-calendar:customers.header-actions')).toBeInTheDocument()
    expect(capturedSpots).toEqual([
      { spotId: 'calendar:customers.header-actions', context: { view: 'week' } },
    ])
    expect(screen.getByRole('button', { name: 'New event' })).toBeInTheDocument()
  })
})
