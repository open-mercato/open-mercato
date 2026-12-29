"use client"

import * as React from 'react'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AgentDefinitionSummaryDto } from './types'

type SourceBadgeProps = {
  source: 'code' | 'file' | 'ui'
  version?: number
  stale?: boolean
  definitionSummary?: AgentDefinitionSummaryDto | null
}

export function SourceBadge({ source, version, stale, definitionSummary }: SourceBadgeProps) {
  const t = useT()
  if (source !== 'ui' && !definitionSummary) return null

  const status = definitionSummary?.status
  const publishedVer = definitionSummary?.publishedVersion ?? version
  const draftVer = definitionSummary?.draftVersion

  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="agent-source-badge">
      {status === 'draft' ? (
        <StatusBadge variant="warning">
          {t('agent_orchestrator.agents.source.uiDraft', 'UI · Draft v{version}', { version: draftVer ?? 1 })}
        </StatusBadge>
      ) : status === 'archived' ? (
        <StatusBadge variant="neutral">
          {t('agent_orchestrator.agents.source.uiArchived', 'UI · Archived')}
        </StatusBadge>
      ) : (
        <StatusBadge variant="info">
          {t('agent_orchestrator.agents.source.uiPublished', 'UI · Published v{version}', {
            version: publishedVer ?? 1,
          })}
        </StatusBadge>
      )}
      {status === 'published_with_draft' && draftVer != null ? (
        <StatusBadge variant="warning">
          {t('agent_orchestrator.agents.source.draftChip', 'Draft v{version}', { version: draftVer })}
        </StatusBadge>
      ) : null}
      {stale ? (
        <StatusBadge variant="error">
          {t('agent_orchestrator.agents.source.stale', 'Stale')}
        </StatusBadge>
      ) : null}
    </span>
  )
}
