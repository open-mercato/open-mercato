"use client"

import * as React from 'react'
import { EyeOff } from 'lucide-react'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { useT } from '@open-mercato/shared/lib/i18n/context'

/** Stands in for run content the server withheld from this viewer (`contentRedacted`). */
export function ContentHiddenNotice({ className }: { className?: string }) {
  const t = useT()
  return (
    <Alert
      status="information"
      style="lighter"
      size="sm"
      icon={<EyeOff aria-hidden="true" />}
      className={className}
      data-testid="run-content-hidden"
    >
      <AlertDescription>
        {t(
          'agent_orchestrator.contentHidden.description',
          'Hidden. Only the person who started this run and people with permission to view run content can see this.',
        )}
      </AlertDescription>
    </Alert>
  )
}

/** The same state for a table cell or a single field. */
export function ContentHiddenLabel() {
  const t = useT()
  return (
    <span
      className="inline-flex items-center gap-1 text-muted-foreground"
      title={t(
        'agent_orchestrator.contentHidden.description',
        'Hidden. Only the person who started this run and people with permission to view run content can see this.',
      )}
      data-testid="run-content-hidden"
    >
      <EyeOff className="size-3.5 shrink-0" aria-hidden="true" />
      {t('agent_orchestrator.contentHidden.label', 'Hidden')}
    </span>
  )
}
