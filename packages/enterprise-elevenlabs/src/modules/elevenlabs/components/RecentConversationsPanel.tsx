'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import {
  conversationHref,
  conversationStatusTone,
  durationSeconds,
  formatDuration,
  type ConversationListResponse,
} from './conversationPresentation'

type Props = {
  filter: { bindingId: string } | { subjectId: string }
  pageSize?: number
  showBinding?: boolean
  emptyTitle: string
  emptyDescription?: string
  testId?: string
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'hidden' }
  | { kind: 'ready'; data: ConversationListResponse }

/** Recent voice conversations for a binding or a subject record, newest first, linking to the detail page. */
export function RecentConversationsPanel({ filter, pageSize = 10, showBinding = false, emptyTitle, emptyDescription, testId }: Props) {
  const t = useT()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const filterKey = 'bindingId' in filter ? `bindingId=${filter.bindingId}` : `subjectId=${filter.subjectId}`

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
  }, [filterKey, pageSize])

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
            <TableHead>{t('elevenlabs.conversations.columns.requestedAt', 'Requested')}</TableHead>
            {showBinding ? <TableHead>{t('elevenlabs.conversations.columns.binding', 'Agent')}</TableHead> : null}
            <TableHead>{t('elevenlabs.conversations.columns.status', 'Status')}</TableHead>
            <TableHead>{t('elevenlabs.conversations.columns.outcome', 'Outcome')}</TableHead>
            <TableHead>{t('elevenlabs.conversations.columns.duration', 'Duration')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {state.data.items.map((item) => (
            <TableRow key={item.id} data-testid="elevenlabs-conversation-row">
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
          ))}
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
