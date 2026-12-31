/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import { ReportChart } from '../widgets/ReportChart'

jest.mock('@open-mercato/ui/backend/charts/FunnelChartImpl', () => ({
  __esModule: true,
  default: () => <div data-testid="funnel-chart-impl" />,
}))

const columns: ReportColumnDescriptor[] = [
  { key: 'stage', kind: 'enum', options: [{ value: 'lead', labelKey: 'stage.lead' }, { value: 'won', labelKey: 'stage.won' }] },
  { key: 'count_id', kind: 'integer', aggregation: 'count' },
]

describe('ReportChart funnel', () => {
  it('renders steps in row order with localized labels and percentages', async () => {
    renderWithProviders(
      <ReportChart
        spec={{ type: 'funnel', xField: 'stage', yFields: ['count_id'], showLegend: false }}
        rows={[{ stage: 'lead', count_id: 200 }, { stage: 'won', count_id: 50 }]}
        columns={columns}
      />,
      {
        locale: 'de',
        dict: {
          'stage.lead': 'Interessent',
          'stage.won': 'Gewonnen',
          'reports.chart.funnel.ofFirst': 'vom ersten',
          'reports.chart.funnel.ofPrevious': 'vom vorherigen',
        },
      },
    )
    await screen.findByTestId('funnel-chart-impl')
    const steps = screen.getAllByTestId('funnel-chart-step')
    expect(steps.map((step) => step.querySelector('p')?.textContent)).toEqual(['Interessent', 'Gewonnen'])
    expect(steps[0].textContent).toContain('100 % vom ersten')
    expect(steps[1].textContent).toContain('25 % vom ersten · 25 % vom vorherigen')
  })

  it('shows the chart empty state without rows', () => {
    renderWithProviders(<ReportChart spec={{ type: 'funnel', xField: 'stage', yFields: ['count_id'] }} rows={[]} columns={columns} />)
    expect(screen.getByTestId('report-chart-empty')).toBeTruthy()
  })
})
