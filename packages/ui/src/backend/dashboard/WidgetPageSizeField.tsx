"use client"

import * as React from 'react'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'

export const WIDGET_PAGE_SIZE_OPTIONS = [5, 10, 15, 20] as const

function snapToOption(value: number): number {
  return WIDGET_PAGE_SIZE_OPTIONS.reduce((best, option) =>
    Math.abs(option - value) < Math.abs(best - value) ? option : best,
  WIDGET_PAGE_SIZE_OPTIONS[0])
}

export type WidgetPageSizeFieldProps = {
  label: string
  value: number
  onChange: (value: number) => void
}

export function WidgetPageSizeField({ label, value, onChange }: WidgetPageSizeFieldProps) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-semibold uppercase text-muted-foreground">{label}</p>
      <SegmentedControl
        size="sm"
        className="w-full"
        value={String(snapToOption(value))}
        onValueChange={(next) => {
          const parsed = Number(next)
          if (Number.isFinite(parsed)) onChange(parsed)
        }}
        aria-label={label}
      >
        {WIDGET_PAGE_SIZE_OPTIONS.map((option) => (
          <SegmentedControlItem key={option} value={String(option)} className="flex-1">
            {option}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
    </div>
  )
}
