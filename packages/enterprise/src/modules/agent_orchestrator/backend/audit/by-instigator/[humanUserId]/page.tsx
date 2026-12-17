"use client"

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { loadAuditDealLabels } from '../../../../components/auditLabels'
import { shortCaseId } from '../../../../components/subjectRef'
import { formatDateTime } from '../../../../components/types'
import {
  buildAuditEntryHref,
  buildProposalHref,
  buildRunTraceHref,
} from '../../../../lib/identity/auditEntryLinks'

type InstigatorEntry = {
  id: string
  commandId: string | null
  actionType: string | null
  actionLabel: string | null
  sourceKey: string | null
  resourceKind: string | null
  resourceId: string | null
  actorUserId: string | null
  actorUserName?: string | null
  onBehalfOfUserId: string | null
  onBehalfOfUserName?: string | null
  createdAt: string | null
  via: 'direct' | 'via_agent'
  agentRunId: string | null
  proposalId: string | null
  agentId?: string | null
  agentVersion?: string | null
}

const ENTRY_LINK_CLASS = 'text-xs font-medium text-foreground underline-offset-4 hover:underline'

type InstigatorResponse = {
  humanUserId: string
  humanUserName?: string | null
  items: InstigatorEntry[]
  total: number
}

type InstigatorChain = {
  humanUserId: string
  humanUserName: string | null
  items: InstigatorEntry[]
  dealLabels: ReadonlyMap<string, string>
}

function userLabel(name: string | null | undefined, id: string | null) {
  if (name) return name
  return id ? shortCaseId(id) : '—'
}

export default function InstigatorAuditChainPage({ params }: { params?: { humanUserId?: string } }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const scopeVersion = useOrganizationScopeVersion()
  const humanUserId = params?.humanUserId ?? ''
  const [chain, setChain] = React.useState<InstigatorChain | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const data = chain?.humanUserId === humanUserId ? chain : null

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setError(null)
      setChain(null)
      const call = await apiCall<InstigatorResponse>(
        `/api/agent_orchestrator/audit/by-instigator/${encodeURIComponent(humanUserId)}`,
        undefined,
        { fallback: { humanUserId, items: [], total: 0 } },
      ).catch(() => null)
      if (cancelled) return
      if (!call?.ok) {
        setError(t('agent_orchestrator.identity.audit.error'))
        setIsLoading(false)
        return
      }
      const humanUserName = call.result?.humanUserName ?? null
      const items = call.result?.items ?? []
      const dealLabels = await loadAuditDealLabels(
        items.filter((entry) => entry.resourceKind === 'customers.deal').map((entry) => entry.resourceId),
      )
      if (cancelled) return
      setChain({ humanUserId, humanUserName, items, dealLabels })
      setIsLoading(false)
    }
    if (humanUserId) void load()
    return () => {
      cancelled = true
    }
  }, [t, humanUserId, scopeVersion])

  return (
    <Page>
      <PageBody>
        <section className="space-y-4">
          <SectionHeader title={t('agent_orchestrator.identity.audit.title')} />
          <p className="text-sm text-muted-foreground">
            {t('agent_orchestrator.identity.audit.description')}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('agent_orchestrator.identity.audit.instigator')}:{' '}
            <span title={humanUserId}>{userLabel(data?.humanUserName, humanUserId)}</span>
          </p>

          {isLoading ? (
            <LoadingMessage label={t('agent_orchestrator.identity.audit.title')} />
          ) : error ? (
            <ErrorMessage label={error} />
          ) : !data || data.items.length === 0 ? (
            <EmptyState title={t('agent_orchestrator.identity.audit.empty')} />
          ) : (
            <ul className="rounded-md border border-border">
              {data.items.map((entry) => (
                <li
                  key={entry.id}
                  className="flex flex-col gap-1 border-b border-border px-3 py-2 last:border-b-0"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate text-sm font-medium text-foreground">
                      {entry.actionLabel ?? entry.commandId ?? entry.actionType ?? '—'}
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                      {formatDateTime(entry.createdAt, locale, dateLocaleSettings) ?? entry.createdAt ?? '—'}
                      <StatusBadge variant={entry.via === 'via_agent' ? 'warning' : 'neutral'}>
                        {entry.via === 'via_agent'
                          ? t('agent_orchestrator.identity.audit.viaAgent')
                          : t('agent_orchestrator.identity.audit.direct')}
                      </StatusBadge>
                    </span>
                  </div>
                  {entry.via === 'via_agent' ? (
                    <p
                      className="text-xs text-muted-foreground"
                      title={t('agent_orchestrator.identity.audit.chain', {
                        agent: entry.actorUserId ?? '—',
                        human: entry.onBehalfOfUserId ?? '—',
                      })}
                    >
                      {t('agent_orchestrator.identity.audit.chain', {
                        agent: userLabel(entry.actorUserName, entry.actorUserId),
                        human: userLabel(entry.onBehalfOfUserName, entry.onBehalfOfUserId),
                      })}
                    </p>
                  ) : null}
                  {entry.agentId ? (
                    <p className="text-xs text-muted-foreground">
                      {entry.agentVersion
                        ? t('agent_orchestrator.identity.audit.producedByVersion', {
                            agent: entry.agentId,
                            version: entry.agentVersion,
                          })
                        : t('agent_orchestrator.identity.audit.producedBy', { agent: entry.agentId })}
                    </p>
                  ) : null}
                  {entry.resourceKind ? (
                    <p className="font-mono text-xs text-muted-foreground">
                      {entry.resourceKind}
                      {entry.resourceId ? (
                        <>
                          {' · '}
                          <span title={entry.resourceId}>
                            {(entry.resourceKind === 'customers.deal' ? data.dealLabels.get(entry.resourceId) : undefined)
                              ?? shortCaseId(entry.resourceId)}
                          </span>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    <Link href={buildAuditEntryHref(entry.id)} className={ENTRY_LINK_CLASS} data-testid="instigator-entry-audit-link">
                      {t('agent_orchestrator.audit.links.openEntry')}
                    </Link>
                    {entry.agentRunId ? (
                      <Link href={buildRunTraceHref(entry.agentRunId)} className={ENTRY_LINK_CLASS} data-testid="instigator-entry-run-link">
                        {t('agent_orchestrator.audit.links.openRun')}
                      </Link>
                    ) : null}
                    {entry.proposalId ? (
                      <Link href={buildProposalHref(entry.proposalId)} className={ENTRY_LINK_CLASS} data-testid="instigator-entry-proposal-link">
                        {t('agent_orchestrator.audit.links.openProposal')}
                      </Link>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </PageBody>
    </Page>
  )
}
