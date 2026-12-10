"use client"

import * as React from 'react'
import { Sparkles } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'

export type AiBuiltMarkProps = {
  /** Short statement that the content was produced by AI, e.g. "Built by AI". */
  label: string
  className?: string
}

/** Marks content a model produced: a violet sparkle and a short label. Content built without a model carries no mark. */
export function AiBuiltMark({ label, className }: AiBuiltMarkProps) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-sm text-chart-violet', className)} data-slot="ai-built-mark">
      <Sparkles className="size-3.5" aria-hidden="true" />
      {label}
    </span>
  )
}

export default AiBuiltMark
