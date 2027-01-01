"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export function RunErrorDetail({ detail }: { detail: string | null | undefined }) {
  const t = useT()
  if (!detail) return null
  return (
    <details className="mt-2" data-testid="run-error-detail">
      <summary className="cursor-pointer text-xs font-medium">
        {t('agent_orchestrator.errors.detailsToggle', 'Details')}
      </summary>
      <p className="mt-1 whitespace-pre-wrap break-words font-mono text-xs">{detail}</p>
    </details>
  )
}
