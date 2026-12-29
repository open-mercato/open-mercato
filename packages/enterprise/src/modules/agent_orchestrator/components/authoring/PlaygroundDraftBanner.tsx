"use client"

import * as React from 'react'
import Link from 'next/link'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type PlaygroundDraftBannerProps = {
  draftVersion?: number | null
  requestedAgentError?: string | null
  onPickAnother?: () => void
}

export function PlaygroundDraftBanner({
  draftVersion,
  requestedAgentError,
  onPickAnother,
}: PlaygroundDraftBannerProps) {
  const t = useT()

  if (requestedAgentError) {
    return (
      <Alert variant="destructive" data-testid="playground-agent-error">
        <AlertTitle>{t('agent_orchestrator.playground.draft.loadErrorTitle', 'Agent unavailable')}</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>{requestedAgentError}</p>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href="/backend/agents">{t('agent_orchestrator.authoring.backToAgents', 'Back to Agents')}</Link>
            </Button>
            {onPickAnother ? (
              <Button type="button" variant="outline" size="sm" onClick={onPickAnother}>
                {t('agent_orchestrator.playground.draft.pickAnother', 'Choose another agent')}
              </Button>
            ) : null}
          </div>
        </AlertDescription>
      </Alert>
    )
  }

  if (draftVersion == null) return null

  return (
    <Alert data-testid="playground-draft-banner">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge variant="warning">
          {t('agent_orchestrator.playground.draft.badge', 'Draft v{version}', { version: draftVersion })}
        </StatusBadge>
        <AlertTitle className="mb-0">
          {t('agent_orchestrator.playground.draft.title', 'Testing unpublished draft')}
        </AlertTitle>
      </div>
      <AlertDescription className="mt-1">
        {t(
          'agent_orchestrator.playground.draft.notice',
          'Draft dry-run proposals are marked as draft, excluded from Caseload and live evaluation, and cannot be disposed.',
        )}
      </AlertDescription>
    </Alert>
  )
}
