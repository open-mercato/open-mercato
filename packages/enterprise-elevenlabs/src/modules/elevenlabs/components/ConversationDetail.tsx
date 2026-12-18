'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { ErrorMessage, LoadingMessage, RecordNotFoundState, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import {
  PhoneCallTranscriptSection,
  type ActiveTranscriptSummary,
} from '@open-mercato/core/modules/phone_calls/components/PhoneCallTranscriptSection'
import {
  agentRunHref,
  conversationStatusTone,
  durationSeconds,
  formatDuration,
  phoneCallHref,
  subjectHref,
  type ConversationDetailResponse,
} from './conversationPresentation'

const BACK_HREF = '/backend/integrations/elevenlabs'
const ACCESS_FEATURES = ['phone_calls.view', 'phone_calls.transcript.view', 'agent_orchestrator.trace.view']

type Access = { resolved: boolean; canViewCall: boolean; canViewTranscript: boolean; canViewTrace: boolean }

type RunToolCall = {
  id: string
  toolName: string
  status: string
  latencyMs: number | null
  errorMessage: string | null
  createdAt: string | null
}

type RunDetailResponse = { run?: { status?: string }; toolCalls?: RunToolCall[] }

type LoadState =
  | { kind: 'loading' }
  | { kind: 'notFound' }
  | { kind: 'error' }
  | { kind: 'ready'; data: ConversationDetailResponse }

type ToolCallsState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; runStatus: string | null; items: RunToolCall[] }

function DetailField({ label, value, testId }: { label: string; value: React.ReactNode; testId?: string }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{value}</dd>
    </div>
  )
}

function useAccess(): Access {
  const [access, setAccess] = React.useState<Access>({ resolved: false, canViewCall: false, canViewTranscript: false, canViewTrace: false })
  React.useEffect(() => {
    let cancelled = false
    apiCall<{ ok?: boolean; granted?: string[] }>(
      '/api/auth/feature-check',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ features: ACCESS_FEATURES }) },
      { fallback: { ok: false, granted: [] } },
    )
      .then((response) => {
        if (cancelled) return
        const granted = Array.isArray(response.result?.granted) ? response.result.granted : []
        const all = response.result?.ok === true
        const canViewCall = all || hasFeature(granted, 'phone_calls.view')
        setAccess({
          resolved: true,
          canViewCall,
          canViewTranscript: canViewCall && (all || hasFeature(granted, 'phone_calls.transcript.view')),
          canViewTrace: all || hasFeature(granted, 'agent_orchestrator.trace.view'),
        })
      })
      .catch(() => {
        if (!cancelled) setAccess({ resolved: true, canViewCall: false, canViewTranscript: false, canViewTrace: false })
      })
    return () => {
      cancelled = true
    }
  }, [])
  return access
}

function TranscriptBlock({ phoneCallId, canView }: { phoneCallId: string; canView: boolean }) {
  const t = useT()
  const [active, setActive] = React.useState<{ loaded: boolean; summary: ActiveTranscriptSummary | null }>({ loaded: false, summary: null })
  const [reloadToken, setReloadToken] = React.useState(0)
  React.useEffect(() => {
    let cancelled = false
    apiCall<{ activeTranscript?: ActiveTranscriptSummary | null }>(`/api/phone_calls/calls/${encodeURIComponent(phoneCallId)}`)
      .then((response) => {
        if (!cancelled) setActive({ loaded: true, summary: response.ok ? response.result?.activeTranscript ?? null : null })
      })
      .catch(() => {
        if (!cancelled) setActive({ loaded: true, summary: null })
      })
    return () => {
      cancelled = true
    }
  }, [phoneCallId, reloadToken])
  useAppEvent('phone_calls.transcript.*', (event) => {
    const payload = event.payload as { phoneCallId?: string } | undefined
    if (payload?.phoneCallId === phoneCallId) setReloadToken((token) => token + 1)
  }, [phoneCallId])
  if (!active.loaded) return <LoadingMessage label={t('elevenlabs.conversation.transcriptLoading', 'Loading transcript…')} />
  return (
    <PhoneCallTranscriptSection
      phoneCallId={phoneCallId}
      activeTranscript={active.summary}
      canView={canView}
      canErase={false}
      onErased={() => setReloadToken((token) => token + 1)}
    />
  )
}

function ToolCallsBlock({ runId }: { runId: string }) {
  const t = useT()
  const [state, setState] = React.useState<ToolCallsState>({ kind: 'idle' })
  React.useEffect(() => {
    let cancelled = false
    setState({ kind: 'loading' })
    apiCall<RunDetailResponse>(`/api/agent_orchestrator/runs/${encodeURIComponent(runId)}`)
      .then((response) => {
        if (cancelled) return
        if (!response.ok || !response.result) {
          setState({ kind: 'error' })
          return
        }
        setState({
          kind: 'ready',
          runStatus: response.result.run?.status ?? null,
          items: Array.isArray(response.result.toolCalls) ? response.result.toolCalls : [],
        })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [runId])
  if (state.kind === 'idle' || state.kind === 'loading') {
    return <LoadingMessage label={t('elevenlabs.conversation.toolCallsLoading', 'Loading tool calls…')} />
  }
  if (state.kind === 'error') return <ErrorMessage label={t('elevenlabs.conversation.toolCallsFailed', 'Could not load the tool calls of the agent run.')} />
  if (state.items.length === 0) {
    return <TabEmptyState title={t('elevenlabs.conversation.toolCallsEmpty', 'The agent called no tools in this conversation.')} />
  }
  return (
    <Table size="compact" data-testid="elevenlabs-conversation-tool-calls">
      <TableHeader>
        <TableRow>
          <TableHead>{t('elevenlabs.conversation.toolCalls.tool', 'Tool')}</TableHead>
          <TableHead>{t('elevenlabs.conversation.toolCalls.status', 'Status')}</TableHead>
          <TableHead>{t('elevenlabs.conversation.toolCalls.latency', 'Latency')}</TableHead>
          <TableHead>{t('elevenlabs.conversation.toolCalls.at', 'At')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {state.items.map((call) => (
          <TableRow key={call.id}>
            <TableCell className="font-mono text-xs">{call.toolName}</TableCell>
            <TableCell>
              <StatusBadge variant={call.status === 'error' ? 'error' : 'success'} dot>
                {call.status === 'error'
                  ? t('elevenlabs.conversation.toolCalls.error', 'Error')
                  : t('elevenlabs.conversation.toolCalls.ok', 'OK')}
              </StatusBadge>
            </TableCell>
            <TableCell className="tabular-nums">{call.latencyMs !== null ? `${call.latencyMs} ms` : '—'}</TableCell>
            <TableCell>{formatDateTime(call.createdAt) ?? '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** Conversation detail: status, outcome, timeline, transcript (phone_calls), tool calls (AO run) and links. */
export function ConversationDetail({ conversationId }: { conversationId: string | null }) {
  const t = useT()
  const access = useAccess()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [reloadToken, setReloadToken] = React.useState(0)

  React.useEffect(() => {
    let cancelled = false
    if (!conversationId) {
      setState({ kind: 'notFound' })
      return
    }
    apiCall<ConversationDetailResponse>(`/api/elevenlabs/conversations/${encodeURIComponent(conversationId)}`)
      .then((response) => {
        if (cancelled) return
        if (response.status === 404 || response.status === 400) {
          setState({ kind: 'notFound' })
          return
        }
        if (!response.ok || !response.result?.conversation) {
          setState({ kind: 'error' })
          return
        }
        setState({ kind: 'ready', data: { conversation: response.result.conversation, receipts: response.result.receipts ?? [] } })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, reloadToken])

  useAppEvent('elevenlabs.conversation.*', (event) => {
    const payload = event.payload as { id?: string } | undefined
    if (payload?.id === conversationId) setReloadToken((token) => token + 1)
  }, [conversationId])

  if (state.kind === 'loading') return <LoadingMessage label={t('elevenlabs.conversation.loading', 'Loading conversation…')} />
  if (state.kind === 'notFound') {
    return (
      <RecordNotFoundState
        label={t('elevenlabs.errors.conversationNotFound', 'Conversation not found')}
        backHref={BACK_HREF}
        backLabel={t('elevenlabs.wizard.backToIntegration', 'Back to ElevenLabs')}
      />
    )
  }
  if (state.kind === 'error') return <ErrorMessage label={t('elevenlabs.conversation.loadFailed', 'Could not load the conversation.')} />

  const { conversation, receipts } = state.data
  const dash = '—'
  const statusLabel = t(`elevenlabs.conversations.status.${conversation.status}`, conversation.status)
  const subjectLink = subjectHref(conversation.subjectEntityType, conversation.subjectId)
  const timeline: Array<{ key: string; label: string; at: string | null }> = [
    { key: 'requested', label: t('elevenlabs.conversation.timeline.requested', 'Requested'), at: conversation.requestedAt },
    { key: 'answered', label: t('elevenlabs.conversation.timeline.answered', 'Answered'), at: conversation.answeredAt },
    { key: 'ended', label: t('elevenlabs.conversation.timeline.ended', 'Ended'), at: conversation.endedAt },
    ...receipts.map((receipt, index) => ({
      key: `receipt-${index}`,
      label: t(`elevenlabs.conversation.timeline.event.${receipt.eventType}`, receipt.eventType),
      at: receipt.receivedAt,
    })),
  ]
    .filter((entry) => entry.at)
    .sort((left, right) => Date.parse(left.at ?? '') - Date.parse(right.at ?? ''))

  return (
    <div className="space-y-6" data-testid="elevenlabs-conversation-detail">
      <FormHeader
        mode="detail"
        backHref={`/backend/elevenlabs/bindings/${encodeURIComponent(conversation.bindingId)}`}
        backLabel={t('elevenlabs.conversation.backToBinding', 'Back to agent binding')}
        entityTypeLabel={t('elevenlabs.conversation.entityType', 'Voice conversation')}
        title={conversation.bindingName ?? t('elevenlabs.conversation.entityType', 'Voice conversation')}
        subtitle={formatDateTime(conversation.requestedAt) ?? undefined}
        statusBadge={
          <StatusBadge variant={conversationStatusTone(conversation.status)} dot>
            <span data-testid="elevenlabs-conversation-status">{statusLabel}</span>
          </StatusBadge>
        }
      />

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <SectionHeader title={t('elevenlabs.conversation.sections.overview', 'Overview')} />
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <DetailField testId="elevenlabs-conversation-outcome" label={t('elevenlabs.conversations.columns.outcome', 'Outcome')} value={conversation.outcome ?? dash} />
          <DetailField label={t('elevenlabs.conversation.fields.channel', 'Channel')} value={t(`elevenlabs.conversation.channel.${conversation.channel}`, conversation.channel)} />
          <DetailField label={t('elevenlabs.conversations.columns.duration', 'Duration')} value={<span className="tabular-nums">{formatDuration(durationSeconds(conversation))}</span>} />
          <DetailField label={t('elevenlabs.conversation.fields.lastError', 'Last error')} value={conversation.lastError ?? dash} />
          <DetailField label={t('elevenlabs.conversation.fields.remoteId', 'ElevenLabs conversation ID')} value={conversation.remoteConversationId ?? dash} />
          <DetailField
            label={t('elevenlabs.conversation.fields.subject', 'Customer')}
            value={subjectLink ? <Link className="text-primary hover:underline" href={subjectLink}>{t('elevenlabs.conversation.openSubject', 'Open record')}</Link> : dash}
          />
          <DetailField
            label={t('elevenlabs.conversation.fields.phoneCall', 'Phone call')}
            value={conversation.phoneCallId && access.canViewCall
              ? <Link className="text-primary hover:underline" href={phoneCallHref(conversation.phoneCallId)} data-testid="elevenlabs-conversation-call-link">{t('elevenlabs.conversation.openCall', 'Open call')}</Link>
              : dash}
          />
          <DetailField
            label={t('elevenlabs.conversation.fields.agentRun', 'Agent run')}
            value={conversation.agentRunId && access.canViewTrace
              ? <Link className="text-primary hover:underline" href={agentRunHref(conversation.agentRunId)}>{t('elevenlabs.conversation.openRun', 'Open run trace')}</Link>
              : dash}
          />
        </dl>
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="elevenlabs-conversation-timeline">
        <SectionHeader title={t('elevenlabs.conversation.sections.timeline', 'Timeline')} count={timeline.length} />
        <ol className="space-y-2">
          {timeline.map((entry) => (
            <li key={entry.key} className="flex items-center justify-between gap-4 text-sm">
              <span>{entry.label}</span>
              <span className="text-muted-foreground">{formatDateTime(entry.at) ?? dash}</span>
            </li>
          ))}
        </ol>
      </section>

      {access.resolved ? (
        conversation.phoneCallId && access.canViewCall ? (
          <TranscriptBlock phoneCallId={conversation.phoneCallId} canView={access.canViewTranscript} />
        ) : (
          <section className="space-y-3 rounded-lg border border-border bg-card p-4">
            <SectionHeader title={t('elevenlabs.conversation.sections.transcript', 'Transcript')} />
            <TabEmptyState
              title={conversation.phoneCallId
                ? t('elevenlabs.conversation.transcriptNoAccess', 'You do not have access to call transcripts.')
                : t('elevenlabs.conversation.transcriptPending', 'The transcript appears after ElevenLabs reports the end of the call.')}
            />
          </section>
        )
      ) : null}

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <SectionHeader title={t('elevenlabs.conversation.sections.toolCalls', 'Tool calls')} />
        {!access.resolved ? null : !conversation.agentRunId ? (
          <TabEmptyState title={t('elevenlabs.conversation.noRun', 'This conversation has no agent run.')} />
        ) : access.canViewTrace ? (
          <ToolCallsBlock runId={conversation.agentRunId} />
        ) : (
          <TabEmptyState title={t('elevenlabs.conversation.toolCallsNoAccess', 'You do not have access to agent traces.')} />
        )}
      </section>
    </div>
  )
}

export default ConversationDetail
