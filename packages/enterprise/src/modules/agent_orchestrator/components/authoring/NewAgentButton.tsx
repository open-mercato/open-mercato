"use client"

import * as React from 'react'
import Link from 'next/link'
import { Plus } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type NewAgentButtonProps = {
  canAuthor: boolean
  hasSingleOrg: boolean
}

export function NewAgentButton({ canAuthor, hasSingleOrg }: NewAgentButtonProps) {
  const t = useT()
  if (!canAuthor) return null

  if (!hasSingleOrg) {
    return (
      <SimpleTooltip
        content={t(
          'agent_orchestrator.authoring.selectOrganizationHint',
          'Select an organization to create or edit UI agents',
        )}
        side="bottom"
      >
        <span className="inline-flex">
          <Button size="sm" disabled data-testid="new-agent-button-disabled">
            <Plus className="mr-1.5 size-4" />
            {t('agent_orchestrator.agents.actions.newAgent', 'New agent')}
          </Button>
        </span>
      </SimpleTooltip>
    )
  }

  return (
    <Button asChild size="sm" data-testid="new-agent-button">
      <Link href="/backend/agents/new">
        <Plus className="mr-1.5 size-4" />
        {t('agent_orchestrator.agents.actions.newAgent', 'New agent')}
      </Link>
    </Button>
  )
}
