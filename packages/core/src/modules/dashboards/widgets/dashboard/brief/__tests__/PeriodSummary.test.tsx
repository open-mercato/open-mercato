/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { PeriodSummary, comparisonRange, formatDayRange } from '../PeriodSummary'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))

describe('PeriodSummary', () => {
  it('shifts the comparison by the length of the range or by a year', () => {
    expect(comparisonRange('2026-10-12', '2026-11-10', 'previous_period')).toEqual({ from: '2026-09-12', to: '2026-10-11' })
    expect(comparisonRange('2026-10-12', '2026-11-10', 'previous_year')).toEqual({ from: '2025-10-12', to: '2025-11-10' })
    expect(comparisonRange('2026-10-12', '2026-11-10', 'none')).toBeNull()
  })

  it('leaves the year out only while the range stays in the current year', () => {
    const now = new Date('2026-11-10T12:00:00.000Z')
    expect(formatDayRange('2026-10-12', '2026-11-10', 'en-GB', now)).not.toContain('2026')
    expect(formatDayRange('2025-10-12', '2025-11-10', 'en-GB', now)).toContain('2025')
  })

  it('names a rolling preset and its comparison, and falls back to the generic comparison for calendar presets', () => {
    const { rerender } = render(<PeriodSummary from="2026-10-12" to="2026-11-10" compare="previous_period" preset="last_30_days" locale="en-GB" />)
    expect(screen.getByText('dashboard.v2.dateRange.preset.last_30_days')).toBeInTheDocument()
    expect(screen.getByText('dashboards.analytics.comparison.vsPrevious30Days')).toBeInTheDocument()

    rerender(<PeriodSummary from="2026-11-01" to="2026-11-10" compare="previous_period" preset="this_month" locale="en-GB" />)
    expect(screen.getByText('dashboards.analytics.comparison.vsPreviousPeriod')).toBeInTheDocument()

    rerender(<PeriodSummary from="2026-11-01" to="2026-11-10" compare="none" preset="custom" locale="en-GB" />)
    expect(screen.queryByText('dashboard.v2.dateRange.preset.custom')).toBeNull()
    expect(screen.queryByText('dashboards.widgets.ask.comparison')).toBeNull()
  })
})
