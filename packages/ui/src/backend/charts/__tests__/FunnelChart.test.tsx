import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { FunnelChart, computeFunnelSteps } from '../FunnelChart'

jest.mock('../FunnelChartImpl', () => ({
  __esModule: true,
  default: () => <div data-testid="funnel-chart-impl" />,
}))

const percent = (ratio: number | null) => (ratio === null ? '—' : `${Math.round(ratio * 100)}%`)

describe('computeFunnelSteps', () => {
  test('computes % of first and % of previous when not given', () => {
    expect(computeFunnelSteps([
      { name: 'Lead', value: 200 },
      { name: 'Qualified', value: 50 },
      { name: 'Won', value: 10 },
    ])).toEqual([
      { name: 'Lead', value: 200, pctOfFirst: 1, pctOfPrevious: null },
      { name: 'Qualified', value: 50, pctOfFirst: 0.25, pctOfPrevious: 0.25 },
      { name: 'Won', value: 10, pctOfFirst: 0.05, pctOfPrevious: 0.2 },
    ])
  })

  test('keeps given percentages and has none for a zero base', () => {
    expect(computeFunnelSteps([
      { name: 'A', value: 0 },
      { name: 'B', value: 5, pctOfFirst: 0.9 },
    ])).toEqual([
      { name: 'A', value: 0, pctOfFirst: null, pctOfPrevious: null },
      { name: 'B', value: 5, pctOfFirst: 0.9, pctOfPrevious: null },
    ])
  })
})

describe('FunnelChart', () => {
  test('renders one labelled step per entry with value and percentages', async () => {
    renderWithProviders(
      <FunnelChart
        data={[{ name: 'Lead', value: 200 }, { name: 'Won', value: 50 }]}
        valueFormatter={(value) => `${value} deals`}
        percentFormatter={percent}
        ofFirstLabel="of first"
        ofPreviousLabel="of previous"
      />,
    )
    await screen.findByTestId('funnel-chart-impl')
    const steps = screen.getAllByTestId('funnel-chart-step')
    expect(steps).toHaveLength(2)
    expect(steps[0].textContent).toContain('Lead')
    expect(steps[0].textContent).toContain('200 deals')
    expect(steps[0].textContent).toContain('100% of first')
    expect(steps[0].textContent).not.toContain('of previous')
    expect(steps[1].textContent).toContain('Won')
    expect(steps[1].textContent).toContain('25% of first · 25% of previous')
  })

  test('moves the step names to a legend when the legend is on', async () => {
    renderWithProviders(<FunnelChart data={[{ name: 'Lead', value: 2 }, { name: 'Won', value: 1 }]} showLegend percentFormatter={percent} />)
    await screen.findByTestId('funnel-chart-impl')
    expect(screen.getByTestId('funnel-chart-legend').textContent).toContain('Lead')
    expect(screen.getAllByTestId('funnel-chart-step')[0].textContent).not.toContain('Lead')
  })

  test('shows the empty state without data', () => {
    renderWithProviders(<FunnelChart data={[]} emptyMessage="Nothing to show" />)
    expect(screen.getByTestId('funnel-chart-empty').textContent).toContain('Nothing to show')
    expect(screen.queryByTestId('funnel-chart-step')).toBeNull()
  })
})
