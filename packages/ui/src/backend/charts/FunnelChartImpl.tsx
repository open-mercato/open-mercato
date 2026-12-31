"use client"

import * as React from 'react'
import {
  Cell,
  Funnel,
  FunnelChart as RechartsFunnelChart,
  ResponsiveContainer,
  Tooltip,
} from 'recharts'
import { ChartTooltipContent } from './ChartUtils'
import type { FunnelChartStep } from './FunnelChart'

type ImplProps = {
  steps: FunnelChartStep[]
  fills: string[]
  valueFormatter: (value: number) => string
  showTooltip: boolean
}

/** Recharts funnel: one trapezoid per step, equal step heights so the HTML step labels line up. */
export default function FunnelChartImpl({ steps, fills, valueFormatter, showTooltip }: ImplProps) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <RechartsFunnelChart margin={{ top: 0, right: 0, bottom: 0, left: 0 }}>
        {showTooltip ? (
          <Tooltip content={<ChartTooltipContent valueFormatter={valueFormatter} hideLabel />} />
        ) : null}
        <Funnel
          data={steps}
          dataKey="value"
          nameKey="name"
          lastShapeType="rectangle"
          isAnimationActive={false}
          stroke="var(--background)"
        >
          {steps.map((step, idx) => (
            <Cell key={`${step.name}-${idx}`} fill={fills[idx]} />
          ))}
        </Funnel>
      </RechartsFunnelChart>
    </ResponsiveContainer>
  )
}
