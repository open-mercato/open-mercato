/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render, screen } from '@testing-library/react'

type SeriesProps = { dataKey?: string; name?: string }
const series: Array<{ kind: string; props: SeriesProps }> = []

jest.mock('recharts', () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  const Empty = () => null
  const recordSeries = (kind: string) => (props: SeriesProps) => {
    series.push({ kind, props })
    return null
  }
  return {
    ResponsiveContainer: Passthrough,
    LineChart: Passthrough,
    AreaChart: Passthrough,
    BarChart: Passthrough,
    XAxis: Empty,
    YAxis: Empty,
    CartesianGrid: Empty,
    Tooltip: Empty,
    Legend: Empty,
    Line: recordSeries('line'),
    Area: recordSeries('area'),
    Bar: recordSeries('bar'),
  }
})

import LineChartImpl from '../LineChartImpl'
import BarChartImpl from '../BarChartImpl'
import { ChartTooltipContent } from '../ChartUtils'

const data = [{ day: 'Mon', planned: 1, actual: 2 }]
const categories = ['planned', 'actual']
const categoryLabels = { planned: 'Planned' }
const valueFormatter = (value: number) => String(value)

function namesOf(kind: string) {
  return series.filter((entry) => entry.kind === kind).map((entry) => [entry.props.dataKey, entry.props.name])
}

describe('chart series names', () => {
  beforeEach(() => {
    series.length = 0
  })

  it('names line series from categoryLabels so the legend matches the tooltip', () => {
    render(
      <LineChartImpl
        data={data}
        index="day"
        categories={categories}
        categoryLabels={categoryLabels}
        valueFormatter={valueFormatter}
      />,
    )
    expect(namesOf('line')).toEqual([
      ['planned', 'Planned'],
      ['actual', 'actual'],
    ])
  })

  it('names area series from categoryLabels', () => {
    render(
      <LineChartImpl
        data={data}
        index="day"
        categories={categories}
        categoryLabels={categoryLabels}
        valueFormatter={valueFormatter}
        showArea
      />,
    )
    expect(namesOf('area')).toEqual([
      ['planned', 'Planned'],
      ['actual', 'actual'],
    ])
  })

  it('names bar series from categoryLabels and falls back to the data key', () => {
    render(
      <BarChartImpl
        data={data}
        index="day"
        categories={categories}
        categoryLabels={categoryLabels}
        valueFormatter={valueFormatter}
      />,
    )
    expect(namesOf('bar')).toEqual([
      ['planned', 'Planned'],
      ['actual', 'actual'],
    ])
  })
})

describe('chart tooltip series labels', () => {
  it('labels each value by its data key when a label equals another series key', () => {
    // Series `a` is labelled "b", and `b` is also a data key. The series name the
    // chart passes for `a` is already "b", so a lookup by name would relabel it "B2".
    render(
      <ChartTooltipContent
        active
        label="Mon"
        payload={[
          { name: 'b', dataKey: 'a', value: 1 },
          { name: 'B2', dataKey: 'b', value: 2 },
        ]}
        categoryLabels={{ a: 'b', b: 'B2' }}
        valueFormatter={valueFormatter}
      />,
    )
    const rows = screen.getAllByText(/^(b|B2)$/).map((node) => node.textContent)
    expect(rows).toEqual(['b', 'B2'])
  })

  it('still resolves labels by name for payloads without a data key', () => {
    render(
      <ChartTooltipContent
        active
        payload={[{ name: 'planned', value: 1 }]}
        categoryLabels={{ planned: 'Planned' }}
        valueFormatter={valueFormatter}
        hideLabel
      />,
    )
    expect(screen.getByText('Planned')).toBeTruthy()
  })

  it('keeps nameKey lookups for pie-style payloads', () => {
    render(
      <ChartTooltipContent
        active
        payload={[{ name: 'ignored', dataKey: 'value', value: 3, payload: { segment: 'web' } }]}
        nameKey="segment"
        categoryLabels={{ web: 'Web store' }}
        valueFormatter={valueFormatter}
        hideLabel
      />,
    )
    expect(screen.getByText('Web store')).toBeTruthy()
  })
})
