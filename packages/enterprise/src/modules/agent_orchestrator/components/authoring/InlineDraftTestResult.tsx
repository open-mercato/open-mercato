"use client"

import * as React from 'react'
import Link from 'next/link'
import { ExternalLink, X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { AgentRunProgressPanel } from '../AgentRunProgressPanel'
import { RunErrorDetail } from '../RunErrorDetail'
import { resolveDeclaredFacts } from '../proposalFactsData'
import type { AgentFactView } from '../types'

export type InlineDraftTestOutcome = {
  runId: string | null
  proposalId: string | null
  kind: 'research' | 'proposal' | 'artifact' | 'pending' | string
  data?: unknown
  proposal?: {
    rationale?: string
    options?: Array<{
      id: string
      label: string
      rationale?: string
      confidence?: number
      actions?: Array<{ type: string; payload?: Record<string, unknown>; risk?: string }>
    }>
  }
  integrity?: { outcome?: string | null } | null
  savedFirst: boolean
  input: unknown
}

export type InlineDraftTestState =
  | { phase: 'idle' }
  | { phase: 'saving' }
  | { phase: 'running'; clientRunId: string }
  | { phase: 'done'; result: InlineDraftTestOutcome }
  | { phase: 'error'; message: string; detail?: string | null }

type InlineDraftTestResultProps = {
  state: InlineDraftTestState
  agentId: string
  facts: AgentFactView[]
  onDismiss: () => void
}

export function InlineDraftTestResult({
  state,
  agentId,
  facts,
  onDismiss,
}: InlineDraftTestResultProps) {
  const t = useT()
  const locale = useLocale()

  if (state.phase === 'idle') return null

  if (state.phase === 'saving' || state.phase === 'running') {
    return (
      <AgentRunProgressPanel
        phase={state.phase}
        clientRunId={state.phase === 'running' ? state.clientRunId : null}
      />
    )
  }

  if (state.phase === 'error') {
    return (
      <Alert status="error" data-testid="inline-draft-test-error">
        <div className="flex items-start justify-between gap-2">
          <div>
            <AlertTitle>{t('agent_orchestrator.authoring.test.errorTitle', 'Draft test failed')}</AlertTitle>
            <AlertDescription>{state.message}</AlertDescription>
            <RunErrorDetail detail={state.detail} />
          </div>
          <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0" onClick={onDismiss} aria-label={t('agent_orchestrator.authoring.test.dismiss', 'Dismiss')}>
            <X className="size-4" />
          </Button>
        </div>
      </Alert>
    )
  }

  const { result } = state
  const resolvedFacts = facts.length > 0
    ? resolveDeclaredFacts(
        facts,
        {
          input: result.input,
          payload: result.proposal ?? null,
          output: result.kind === 'research' ? result.data : { kind: result.kind, proposal: result.proposal },
        },
        locale,
      )
    : []

  const previewPayload = result.kind === 'proposal' ? result.proposal : result.data
  const integrityOutcome = result.integrity?.outcome ?? null

  return (
    <div
      className="space-y-3 rounded-xl border border-border bg-muted/50 p-4"
      data-testid="inline-draft-test-result"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">
              {result.savedFirst
                ? t('agent_orchestrator.authoring.test.savedAndRanTitle', 'Draft saved and tested')
                : t('agent_orchestrator.authoring.test.resultTitle', 'Draft test result')}
            </span>
            <StatusBadge variant={result.kind === 'proposal' ? 'info' : 'success'}>
              {result.kind}
            </StatusBadge>
            {integrityOutcome ? (
              <StatusBadge variant={integrityOutcome === 'clean' ? 'success' : 'warning'}>
                {t('agent_orchestrator.authoring.test.integrityBadge', 'Integrity: {outcome}', {
                  outcome: integrityOutcome,
                })}
              </StatusBadge>
            ) : null}
          </div>
          {result.runId ? (
            <p className="font-mono text-xs text-muted-foreground">
              {t('agent_orchestrator.authoring.test.runIdLabel', 'Run {runId}', { runId: result.runId })}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {result.runId ? (
            <Button asChild type="button" variant="outline" size="sm">
              <Link href={`/backend/traces/${encodeURIComponent(result.runId)}`}>
                {t('agent_orchestrator.authoring.test.openTrace', 'Trace')}
                <ExternalLink className="ml-1 size-3.5" />
              </Link>
            </Button>
          ) : null}
          {agentId ? (
            <Button asChild type="button" variant="outline" size="sm">
              <Link href={`/backend/playground?agent=${encodeURIComponent(agentId)}&lifecycle=draft`}>
                {t('agent_orchestrator.authoring.test.openPlayground', 'Playground')}
                <ExternalLink className="ml-1 size-3.5" />
              </Link>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={onDismiss}
            aria-label={t('agent_orchestrator.authoring.test.dismiss', 'Dismiss')}
          >
            <X className="size-4" />
          </Button>
        </div>
      </div>

      {resolvedFacts.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {resolvedFacts.map((fact, index) => (
            <div key={`${fact.label}-${index}`} className="rounded-lg bg-card px-3 py-2">
              <div className="text-xs text-muted-foreground">{fact.label}</div>
              <div className="truncate text-sm font-semibold text-foreground">{fact.value}</div>
            </div>
          ))}
        </div>
      ) : null}

      {result.kind === 'proposal' && Array.isArray(result.proposal?.options) && result.proposal.options.length > 0 ? (
        <div className="space-y-1.5">
          {result.proposal.options.map((option) => (
            <div
              key={option.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card px-3 py-2 text-xs"
            >
              <div className="min-w-0">
                <span className="font-medium text-foreground">{option.label}</span>
                {option.rationale ? (
                  <p className="text-muted-foreground">{option.rationale}</p>
                ) : null}
              </div>
              {typeof option.confidence === 'number' ? (
                <StatusBadge variant="neutral">
                  {`${Math.round(option.confidence * 100)}%`}
                </StatusBadge>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <pre className="max-h-64 overflow-auto rounded-lg bg-card p-3 font-mono text-xs text-foreground">
        {JSON.stringify(previewPayload ?? {}, null, 2)}
      </pre>
    </div>
  )
}
