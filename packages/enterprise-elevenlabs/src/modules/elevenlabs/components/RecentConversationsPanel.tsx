'use client'

import * as React from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import {
  conversationHref,
  conversationStatusTone,
  durationSeconds,
  formatDuration,
  type ConversationListResponse,
} from './conversationPresentation'
import { TranscriptBlock, useConversationAccess } from './ConversationTranscript'

type Props = {
  filter: { bindingId: string } | { subjectId: string }
  pageSize?: number
  showBinding?: boolean
  emptyTitle: string
  emptyDescription?: string
  testId?: string
  /** Lets each row with a recorded call expand to its transcript, loaded only when expanded. */
  expandableTranscripts?: boolean
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'hidden' }
  | { kind: 'ready'; data: ConversationListResponse }

function TranscriptToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const t = useT()
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="xs"
      aria-expanded={expanded}
      aria-label={expanded
        ? t('elevenlabs.conversations.hideTranscript', 'Hide transcript')
        : t('elevenlabs.conversations.showTranscript', 'Show transcript')}
      onClick={onToggle}
      data-testid="elevenlabs-conversation-transcript-toggle"
    >
      {expanded ? <ChevronDown /> : <ChevronRight />}
    </IconButton>
  )
}

function ExpandedTranscript({ phoneCallId }: { phoneCallId: string }) {
  const t = useT()
  const access = useConversationAccess()
  if (!access.resolved) return <LoadingMessage label={t('elevenlabs.conversation.transcriptLoading', 'Loading transcript…')} />
  if (!access.canViewCall) {
    return <p className="text-sm text-muted-foreground">{t('elevenlabs.conversation.transcriptNoAccess', 'You do not have access to call transcripts.')}</p>
  }
  return <TranscriptBlock phoneCallId={phoneCallId} canView={access.canViewTranscript} />
}

/** Recent voice conversations for a binding or a subject record, newest first, linking to the detail page. */
export function RecentConversationsPanel({
  filter,
  pageSize = 10,
  showBinding = false,
  emptyTitle,
  emptyDescription,
  testId,
  expandableTranscripts = false,
}: Props) {
  const t = useT()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [expandedId, setExpandedId] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const filterKey = 'bindingId' in filter ? `bindingId=${filter.bindingId}` : `subjectId=${filter.subjectId}`
  const filterField = 'bindingId' in filter ? 'bindingId' : 'subjectId'
  const filterValue = 'bindingId' in filter ? filter.bindingId : filter.subjectId

  useAppEvent('elevenlabs.conversation.*', (event) => {
    const payload = event.payload as Record<string, unknown> | undefined
    if (payload?.[filterField] === filterValue) setReloadToken((token) => token + 1)
  }, [filterField, filterValue])

  React.useEffect(() => {
    let cancelled = false
    const params = new URLSearchParams(filterKey)
    params.set('pageSize', String(pageSize))
    apiCall<ConversationListResponse>(`/api/elevenlabs/conversations?${params.toString()}`)
      .then((response) => {
        if (cancelled) return
        if (response.status === 403 || response.status === 404 || response.status === 409) {
          setState({ kind: 'hidden' })
          return
        }
        if (!response.ok || !response.result) {
          setState({ kind: 'error' })
          return
        }
        setState({ kind: 'ready', data: { items: response.result.items ?? [], total: response.result.total ?? 0 } })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [filterKey, pageSize, reloadToken])

  if (state.kind === 'loading') return <LoadingMessage label={t('elevenlabs.conversations.loading', 'Loading conversations…')} />
  if (state.kind === 'error') return <ErrorMessage label={t('elevenlabs.conversations.loadFailed', 'Could not load conversations.')} />
  if (state.kind === 'hidden') {
    return <TabEmptyState title={t('elevenlabs.conversations.unavailable', 'Voice conversations are not available.')} />
  }
  if (state.data.items.length === 0) return <TabEmptyState title={emptyTitle} description={emptyDescription} />

  return (
    <div data-testid={testId}>
      <Table size="compact">
        <TableHeader>
          <TableRow>
            {expandableTranscripts ? <TableHead className="w-8" /> : null}
            <TableHead>{t('elevenlabs.conversations.columns.requestedAt', 'Requested')}</TableHead>
            {showBinding ? <TableHead>{t('elevenlabs.conversations.columns.binding', 'Agent')}</TableHead> : null}
            <TableHead>{t('elevenlabs.conversations.columns.status', 'Status')}</TableHead>
            <TableHead>{t('elevenlabs.conversations.columns.outcome', 'Outcome')}</TableHead>
            <TableHead>{t('elevenlabs.conversations.columns.duration', 'Duration')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {state.data.items.map((item) => {
            const expandable = expandableTranscripts && Boolean(item.phoneCallId)
            const expanded = expandable && expandedId === item.id
            return (
              <React.Fragment key={item.id}>
                <TableRow data-testid="elevenlabs-conversation-row">
                  {expandableTranscripts ? (
                    <TableCell>
                      {expandable ? (
                        <TranscriptToggle expanded={expanded} onToggle={() => setExpandedId(expanded ? null : item.id)} />
                      ) : null}
                    </TableCell>
                  ) : null}
                  <TableCell>
                    <Link href={conversationHref(item.id)} className="text-primary hover:underline">
                      {formatDateTime(item.requestedAt) ?? '—'}
                    </Link>
                  </TableCell>
                  {showBinding ? <TableCell>{item.bindingName ?? '—'}</TableCell> : null}
                  <TableCell>
                    <StatusBadge variant={conversationStatusTone(item.status)} dot>
                      {t(`elevenlabs.conversations.status.${item.status}`, item.status)}
                    </StatusBadge>
                  </TableCell>
                  <TableCell>{item.outcome ?? '—'}</TableCell>
                  <TableCell className="tabular-nums">{formatDuration(durationSeconds(item))}</TableCell>
                </TableRow>
                {expanded && item.phoneCallId ? (
                  <TableRow data-testid="elevenlabs-conversation-transcript-row">
                    <TableCell colSpan={showBinding ? 6 : 5}>
                      <ExpandedTranscript phoneCallId={item.phoneCallId} />
                    </TableCell>
                  </TableRow>
                ) : null}
              </React.Fragment>
            )
          })}
        </TableBody>
      </Table>
      {state.data.total > state.data.items.length ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('elevenlabs.conversations.more', 'Showing {{shown}} of {{total}} conversations.', {
            shown: state.data.items.length,
            total: state.data.total,
          })}
        </p>
      ) : null}
    </div>
  )
}

export default RecentConversationsPanel
