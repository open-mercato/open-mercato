"use client"

import * as React from 'react'
import { ReferenceLine } from 'recharts'
import {
  REFERENCE_LINE_COLOR,
  REFERENCE_LINE_DASH_ARRAY,
  type ChartReferenceLine,
} from './ChartUtils'

/**
 * Renders `referenceLines` as Recharts `<ReferenceLine>` elements. Call it as a function inside
 * the chart so Recharts sees the elements as direct children. Imported only by the `*Impl`
 * files so recharts stays out of the eager bundle.
 *
 * `ifOverflow="extendDomain"` widens the value axis to include the line, so a target above
 * every data point is still drawn instead of being dropped.
 */
export function renderReferenceLines(lines: ChartReferenceLine[] | undefined): React.ReactNode[] {
  if (!lines?.length) return []
  return lines.map((line, idx) => (
    <ReferenceLine
      key={`${line.axis}-${String(line.value)}-${idx}`}
      {...(line.axis === 'x' ? { x: line.value } : { y: line.value })}
      stroke={REFERENCE_LINE_COLOR}
      strokeDasharray={line.dashed ? REFERENCE_LINE_DASH_ARRAY : undefined}
      ifOverflow="extendDomain"
      label={
        line.label
          ? {
              value: line.label,
              position: line.axis === 'x' ? 'insideTopLeft' : 'insideBottomRight',
              fill: REFERENCE_LINE_COLOR,
              fontSize: 12,
            }
          : undefined
      }
    />
  ))
}
