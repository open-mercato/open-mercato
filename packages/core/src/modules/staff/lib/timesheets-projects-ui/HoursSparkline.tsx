"use client"

import { Sparkline } from '@open-mercato/ui/backend/charts/Sparkline'

export type HoursSparklineProps = {
  values: number[]
  color?: string
  width?: number
  height?: number
  ariaLabel: string
  className?: string
}

export function HoursSparkline({ values, color, width = 54, height = 14, ariaLabel, className }: HoursSparklineProps) {
  return (
    <span className={className} style={{ color, width, height }}>
      <Sparkline values={values.length ? values : [0, 0]} width={width} height={height} ariaLabel={ariaLabel} />
    </span>
  )
}
