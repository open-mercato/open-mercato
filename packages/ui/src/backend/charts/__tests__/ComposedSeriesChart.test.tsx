/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'

type RecordedCall = { kind: string; props: Record<string, unknown> }
const calls: RecordedCall[] = []

jest.mock('recharts', () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  const SvgPassthrough = ({ children }: { children?: React.ReactNode }) => <svg>{children}</svg>
  const record = (kind: string) => (props: Record<string, unknown>) => {
    calls.push({ kind, props })
    return null
  }
  return {
    ResponsiveContainer: Passthrough,
    ComposedChart: SvgPassthrough,
    XAxis: record('xaxis'),
    YAxis: record('yaxis'),
    CartesianGrid: record('grid'),
    Tooltip: record('tooltip'),
    Legend: record('legend'),
    Area: record('area'),
    Line: record('line'),
    ReferenceLine: record('referenceLine'),
  }
})

import ComposedSeriesChartImpl from '../ComposedSeriesChartImpl'
import { ComposedSeriesChart } from '../ComposedSeriesChart'

describe('ComposedSeriesChart', () => {
  beforeEach(() => {
    calls.length = 0
  })

  it('renders per-series area/line, dual Y-axes with rightAxisMinMax floor, dashed referenceLines, and named chart tokens', () => {
    render(
      <ComposedSeriesChartImpl
        data={[
          { label: '12:00', reqCount: 400, err5xxCount: 2, conflict409Count: 1 },
          { label: '12:05', reqCount: 450, err5xxCount: 0, conflict409Count: 0 },
        ]}
        index="label"
        valueFormatter={(v) => String(v)}
        rightAxisMinMax={20}
        series={[
          { key: 'reqCount', label: 'Requests', type: 'area', color: 'emerald', yAxisId: 'left' },
          { key: 'err5xxCount', label: '5xx errors', type: 'line', color: 'rose', yAxisId: 'right' },
          { key: 'conflict409Count', label: '409 conflicts', type: 'line', color: 'orange', yAxisId: 'right' },
        ]}
        referenceLines={[
          { y: 500, label: 'SLO target', color: 'amber', yAxisId: 'left', strokeDasharray: '4 4' },
        ]}
      />,
    )

    const areas = calls.filter((c) => c.kind === 'area')
    expect(areas).toHaveLength(1)
    expect(areas[0].props).toMatchObject({
      dataKey: 'reqCount',
      name: 'Requests',
      stroke: 'var(--chart-emerald)',
      yAxisId: 'left',
    })

    const lines = calls.filter((c) => c.kind === 'line')
    expect(lines).toHaveLength(2)
    expect(lines[0].props).toMatchObject({
      dataKey: 'err5xxCount',
      stroke: 'var(--chart-rose)',
      yAxisId: 'right',
    })
    expect(lines[1].props).toMatchObject({
      dataKey: 'conflict409Count',
      stroke: 'var(--chart-orange)',
      yAxisId: 'right',
    })

    const yAxes = calls.filter((c) => c.kind === 'yaxis')
    expect(yAxes).toHaveLength(2)
    const rightAxis = yAxes.find((y) => y.props.yAxisId === 'right')
    expect(rightAxis).toBeDefined()
    const domain = rightAxis?.props.domain as [number, (max: number) => number]
    expect(domain[0]).toBe(0)
    expect(domain[1](2)).toBe(20)
    expect(domain[1](45)).toBe(45)

    const refLines = calls.filter((c) => c.kind === 'referenceLine')
    expect(refLines).toHaveLength(1)
    expect(refLines[0].props).toMatchObject({
      y: 500,
      stroke: 'var(--chart-amber)',
      strokeDasharray: '4 4',
      yAxisId: 'left',
      ifOverflow: 'extendDomain',
    })

    const leftAxis = yAxes.find((y) => y.props.yAxisId === 'left')
    expect(leftAxis).toBeDefined()
    const leftDomain = leftAxis?.props.domain as [number, (max: number) => number]
    expect(leftDomain[0]).toBe(0)
    expect(leftDomain[1](120)).toBe(500)
    expect(leftDomain[1](850)).toBe(850)
  })

  it('extends both left and right axis domains when reference line targets exceed observed data maxima', () => {
    render(
      <ComposedSeriesChartImpl
        data={[
          { label: '12:00', p95Ms: 45, err5xxCount: 1 },
          { label: '12:05', p95Ms: 85, err5xxCount: 2 },
        ]}
        index="label"
        valueFormatter={(v) => `${v}ms`}
        rightAxisMinMax={20}
        series={[
          { key: 'p95Ms', label: 'All p95', type: 'line', color: 'blue', yAxisId: 'left' },
          { key: 'err5xxCount', label: '5xx errors', type: 'line', color: 'rose', yAxisId: 'right' },
        ]}
        referenceLines={[
          { y: 500, label: 'SLO target', color: 'amber', yAxisId: 'left' },
          { y: 50, label: 'Error cap', color: 'rose', yAxisId: 'right' },
        ]}
      />,
    )

    const yAxes = calls.filter((c) => c.kind === 'yaxis')
    const leftAxis = yAxes.find((y) => y.props.yAxisId === 'left')
    const rightAxis = yAxes.find((y) => y.props.yAxisId === 'right')
    const leftDomain = leftAxis?.props.domain as [number, (max: number) => number]
    const rightDomain = rightAxis?.props.domain as [number, (max: number) => number]

    expect(leftDomain[0]).toBe(0)
    expect(leftDomain[1](85)).toBe(500)
    expect(leftDomain[1](620)).toBe(620)

    expect(rightDomain[0]).toBe(0)
    expect(rightDomain[1](2)).toBe(50)
    expect(rightDomain[1](75)).toBe(75)

    const refLines = calls.filter((c) => c.kind === 'referenceLine')
    expect(refLines).toHaveLength(2)
    expect(refLines.every((r) => r.props.ifOverflow === 'extendDomain')).toBe(true)
  })

  it('renders loading, error, and empty states cleanly', () => {
    const { rerender } = render(
      <I18nProvider locale="en" dict={{}}>
        <ComposedSeriesChart
          title="HTTP Latency"
          data={[]}
          index="label"
          series={[{ key: 'p95', type: 'line', color: 'blue' }]}
          loading
        />
      </I18nProvider>,
    )
    expect(screen.getByText('HTTP Latency')).toBeTruthy()

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <ComposedSeriesChart
          title="HTTP Latency"
          data={[]}
          index="label"
          series={[{ key: 'p95', type: 'line', color: 'blue' }]}
          error="Storage offline"
        />
      </I18nProvider>,
    )
    expect(screen.getByText('Storage offline')).toBeTruthy()

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <ComposedSeriesChart
          title="HTTP Latency"
          data={[]}
          index="label"
          series={[{ key: 'p95', type: 'line', color: 'blue' }]}
          emptyMessage="No series data"
        />
      </I18nProvider>,
    )
    expect(screen.getByText('No series data')).toBeTruthy()
  })
})
