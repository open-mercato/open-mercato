"use client"

import * as React from 'react'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { hasFeature } from '@open-mercato/shared/security/features'
import { OPTIONAL_REQUEST_INIT } from '../optionalRequest'
import type { AgentDefinitionSummaryDto } from './types'

const AGENTS_AUTHOR_FEATURE = 'agent_orchestrator.agents.author'

export function useAuthorAgentDefinitions(scopeVersion: number) {
  const { payload: chromePayload, isReady: chromeReady } = useBackendChrome()
  const canAuthor = React.useMemo(
    () => hasFeature(chromePayload?.grantedFeatures, AGENTS_AUTHOR_FEATURE),
    [chromePayload?.grantedFeatures],
  )
  const hasSingleOrg = chromePayload?.currentOrganization != null
  const [definitions, setDefinitions] = React.useState<AgentDefinitionSummaryDto[]>([])

  React.useEffect(() => {
    if (!chromeReady || !canAuthor || !hasSingleOrg) {
      setDefinitions([])
      return
    }
    setDefinitions([])
    let cancelled = false
    async function loadAll() {
      const collected: AgentDefinitionSummaryDto[] = []
      let page = 1
      while (true) {
        const call = await apiCall<{ items?: AgentDefinitionSummaryDto[]; total?: number }>(
          `/api/agent_orchestrator/agent-definitions?page=${page}&pageSize=100`,
          OPTIONAL_REQUEST_INIT,
          { fallback: { items: [], total: 0 } },
        )
        if (cancelled) return
        if (!call.ok || !Array.isArray(call.result?.items)) break
        collected.push(...call.result.items)
        const total = typeof call.result.total === 'number' ? call.result.total : collected.length
        if (collected.length >= total || call.result.items.length < 100) break
        page += 1
      }
      if (!cancelled) setDefinitions(collected)
    }
    void loadAll().catch(() => {
      if (!cancelled) setDefinitions([])
    })
    return () => {
      cancelled = true
    }
  }, [chromeReady, canAuthor, hasSingleOrg, scopeVersion])

  const definitionsByAgentId = React.useMemo(
    () => new Map(definitions.map((d) => [d.agentId, d])),
    [definitions],
  )

  return { canAuthor, hasSingleOrg, definitions, definitionsByAgentId }
}
