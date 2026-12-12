/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render } from '@testing-library/react'

type RecordedProps = Record<string, unknown>
const recorded: Array<{ kind: string; props: RecordedProps }> = []

jest.mock('recharts', () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  const Empty = () => null
  const record = (kind: string) => (props: RecordedProps) => {
    recorded.push({ kind, props })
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
    Line: record('line'),
    Area: record('area'),
    Bar: record('bar'),
    ReferenceLine: record('referenceLine'),
  }
})

const implProps: RecordedProps[] = []
jest.mock('next/dynamic', () => () => (props: RecordedProps) => {
  implProps.push(props)
  return null
})

import LineChartImpl from '../LineChartImpl'
import BarChartImpl from '../BarChartImpl'
import { LineChart } from '../LineChart'
import { BarChart } from '../BarChart'
import {
  ChartTooltipContent,
  MUTED_SERIES_COLOR,
  REFERENCE_LINE_COLOR,
  REFERENCE_LINE_DASH_ARRAY,
  SERIES_DASH_ARRAY,
  resolveSeriesColors,
  type ChartReferenceLine,
} from '../ChartUtils'

const data = [
  { day: 'Mon', actual: 2, plan: 3, lastYear: 1 },
  { day: 'Tue', actual: 4, plan: 5, lastYear: 2 },
]
const categories = ['lastYear', 'actual', 'plan']
const valueFormatter = (value: number) => String(value)

function propsOf(kind: string) {
  return recorded.filter((entry) => entry.kind === kind).map((entry) => entry.props)
}

describe('chart series styles', () => {
  beforeEach(() => {
    recorded.length = 0
  })

  it('leaves every series solid, in palette order, without reference lines by default', () => {
    render(<LineChartImpl data={data} index="day" categories={categories} valueFormatter={valueFormatter} />)
    const lines = propsOf('line')
    expect(lines.map((props) => props.stroke)).toEqual(['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)'])
    for (const props of lines) {
      expect(props.strokeDasharray).toBeUndefined()
      expect(props.legendType).toBeUndefined()
    }
    expect(propsOf('referenceLine')).toEqual([])
  })

  it('dashes a line series and its legend icon', () => {
    render(
      <LineChartImpl
        data={data}
        index="day"
        categories={categories}
        valueFormatter={valueFormatter}
        seriesStyles={{ plan: { dashed: true } }}
      />,
    )
    const [lastYear, actual, plan] = propsOf('line')
    expect(plan).toMatchObject({ strokeDasharray: SERIES_DASH_ARRAY, legendType: 'plainline' })
    expect(actual.strokeDasharray).toBeUndefined()
    expect(lastYear.strokeDasharray).toBeUndefined()
  })

  it('dashes an area series', () => {
    render(
      <LineChartImpl
        data={data}
        index="day"
        categories={categories}
        valueFormatter={valueFormatter}
        showArea
        seriesStyles={{ plan: { dashed: true } }}
      />,
    )
    const plan = propsOf('area')[2]
    expect(plan).toMatchObject({ strokeDasharray: SERIES_DASH_ARRAY, legendType: 'plainline' })
  })

  it('draws a muted series in the neutral colour without using up a palette colour', () => {
    render(
      <LineChartImpl
        data={data}
        index="day"
        categories={categories}
        valueFormatter={valueFormatter}
        seriesStyles={{ lastYear: { muted: true } }}
      />,
    )
    expect(propsOf('line').map((props) => props.stroke)).toEqual([
      MUTED_SERIES_COLOR,
      'var(--chart-1)',
      'var(--chart-2)',
    ])
  })

  it('keeps explicit colors positional and lets muted win for its own series', () => {
    expect(
      resolveSeriesColors(['a', 'b', 'c'], ['blue', 'rose', 'teal'], { a: { muted: true } }),
    ).toEqual([MUTED_SERIES_COLOR, 'var(--chart-rose)', 'var(--chart-teal)'])
  })

  it('draws a dashed bar series as a dashed outline over a light fill', () => {
    render(
      <BarChartImpl
        data={data}
        index="day"
        categories={categories}
        valueFormatter={valueFormatter}
        seriesStyles={{ lastYear: { muted: true }, plan: { dashed: true } }}
      />,
    )
    const [lastYear, actual, plan] = propsOf('bar')
    expect(lastYear.fill).toBe(MUTED_SERIES_COLOR)
    expect(actual).toMatchObject({ fill: 'var(--chart-1)' })
    expect(actual.stroke).toBeUndefined()
    expect(actual.fillOpacity).toBeUndefined()
    expect(plan).toMatchObject({
      fill: 'var(--chart-2)',
      stroke: 'var(--chart-2)',
      strokeDasharray: SERIES_DASH_ARRAY,
      legendType: 'plainline',
    })
    expect(plan.fillOpacity).toBeLessThan(1)
  })
})

describe('chart reference lines', () => {
  beforeEach(() => {
    recorded.length = 0
  })

  const referenceLines: ChartReferenceLine[] = [
    { axis: 'x', value: 'Tue', label: 'Now' },
    { axis: 'y', value: 10, label: 'Target', dashed: true },
  ]

  it('draws x and y reference lines on a line chart and keeps an out-of-range target visible', () => {
    render(
      <LineChartImpl
        data={data}
        index="day"
        categories={categories}
        valueFormatter={valueFormatter}
        referenceLines={referenceLines}
      />,
    )
    const [now, target] = propsOf('referenceLine')
    expect(now).toMatchObject({ x: 'Tue', stroke: REFERENCE_LINE_COLOR, ifOverflow: 'extendDomain' })
    expect(now.y).toBeUndefined()
    expect(now.strokeDasharray).toBeUndefined()
    expect(now.label).toMatchObject({ value: 'Now', fill: REFERENCE_LINE_COLOR })
    expect(target).toMatchObject({ y: 10, strokeDasharray: REFERENCE_LINE_DASH_ARRAY, ifOverflow: 'extendDomain' })
    expect(target.x).toBeUndefined()
    expect(target.label).toMatchObject({ value: 'Target' })
  })

  it('draws reference lines on a bar chart and omits the label when none is given', () => {
    render(
      <BarChartImpl
        data={data}
        index="day"
        categories={categories}
        valueFormatter={valueFormatter}
        referenceLines={[{ axis: 'y', value: 4 }]}
      />,
    )
    const [target] = propsOf('referenceLine')
    expect(target).toMatchObject({ y: 4, ifOverflow: 'extendDomain' })
    expect(target.label).toBeUndefined()
  })
})

describe('chart tooltip indicator for styled series', () => {
  it('uses the dashed indicator for dashed series only', () => {
    const { container } = render(
      <ChartTooltipContent
        active
        hideLabel
        payload={[
          { name: 'Actual', dataKey: 'actual', value: 1, color: 'red' },
          { name: 'Plan', dataKey: 'plan', value: 2, color: 'blue' },
        ]}
        seriesStyles={{ plan: { dashed: true } }}
        valueFormatter={valueFormatter}
      />,
    )
    expect(container.querySelectorAll('.rounded-full.h-2\\.5')).toHaveLength(1)
    expect(container.querySelectorAll('.border-dashed')).toHaveLength(1)
  })
})

describe('chart wrappers', () => {
  beforeEach(() => {
    implProps.length = 0
  })

  it('pass seriesStyles and referenceLines through to the lazy chart', () => {
    const seriesStyles = { plan: { dashed: true } }
    const referenceLines: ChartReferenceLine[] = [{ axis: 'x', value: 'Tue' }]
    render(
      <>
        <LineChart data={data} index="day" categories={categories} seriesStyles={seriesStyles} referenceLines={referenceLines} />
        <BarChart data={data} index="day" categories={categories} seriesStyles={seriesStyles} referenceLines={referenceLines} />
      </>,
    )
    expect(implProps).toHaveLength(2)
    for (const props of implProps) {
      expect(props.seriesStyles).toBe(seriesStyles)
      expect(props.referenceLines).toBe(referenceLines)
    }
  })
})
