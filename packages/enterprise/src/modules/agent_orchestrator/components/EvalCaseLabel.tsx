"use client"

import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { shortCaseId } from './subjectRef'

export type EvalCaseLabelProps = {
  caseId: string
  name: string | null
  /** Case key of an eval-set file; shown instead of the short id. */
  caseKey?: string | null
  deleted?: boolean
  layout?: 'inline' | 'stacked'
  className?: string
}

/**
 * How an eval case is identified everywhere: its name plus a stable reference.
 * Names are optional and not unique, so the reference is always shown. The case
 * input is encrypted and may hold personal data, so it is never used as a label.
 */
export function EvalCaseLabel({ caseId, name, caseKey, deleted = false, layout = 'inline', className }: EvalCaseLabelProps) {
  const t = useT()
  const fallback = deleted
    ? t('agent_orchestrator.evalCases.col.deleted', 'Deleted case')
    : t('agent_orchestrator.evalCases.col.unnamed', 'Unnamed case')
  return (
    <span className={cn('flex min-w-0', layout === 'stacked' ? 'flex-col' : 'items-center gap-2', className)}>
      <span
        className={cn('min-w-0 truncate text-sm', name ? 'font-medium text-foreground' : 'text-muted-foreground')}
        title={name ?? undefined}
      >
        {name ?? fallback}
      </span>
      <span
        className={cn('font-mono text-xs text-muted-foreground', layout === 'stacked' ? 'truncate' : 'shrink-0')}
        title={caseKey ?? caseId}
      >
        {caseKey ?? shortCaseId(caseId)}
      </span>
    </span>
  )
}

export default EvalCaseLabel
