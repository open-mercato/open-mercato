'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { isLowSample } from '../../lib/costs/costStats'

export function LowSampleHint({ count, className }: { count: number | null | undefined; className?: string }) {
  const t = useT()
  if (!isLowSample(count)) return null
  return (
    <span
      className={cn('text-xs font-normal text-status-warning-text', className)}
      title={t('agent_orchestrator.costs.lowSample.hint', 'Too few priced samples ({count}) in this window for reliable percentiles.', { count: count ?? 0 })}
      data-testid="low-sample-hint"
    >
      {t('agent_orchestrator.costs.lowSample.label', 'low sample')}
    </span>
  )
}

export default LowSampleHint
