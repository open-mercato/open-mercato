"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { PHONE_CALL_RESOURCE_KIND } from '@open-mercato/shared/modules/phone_calls/types'
import type { PhoneCallTranscriptSegment } from '@open-mercato/shared/modules/phone_calls/types'
import { formatCallDuration } from '../lib/presentation'

export type ActiveTranscriptSummary = {
  versionId: string
  version: number
  language: string | null
  segmentCount: number
  createdAt: string
}

type TranscriptVersionSummary = { versionId: string; version: number; createdAt: string; isActive: boolean }

type TranscriptResponse = {
  versionId: string
  version: number
  isActive: boolean
  language: string | null
  segmentCount: number
  segments: PhoneCallTranscriptSegment[]
  createdAt: string
  versions: TranscriptVersionSummary[]
}

type TranscriptState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: TranscriptResponse }

type Props = {
  phoneCallId: string
  activeTranscript: ActiveTranscriptSummary | null
  canView: boolean
  canErase: boolean
  onErased: () => void
}

export function PhoneCallTranscriptSection({ phoneCallId, activeTranscript, canView, canErase, onErased }: Props) {
  const t = useT()
  const [selectedVersion, setSelectedVersion] = React.useState<number | null>(null)
  const [state, setState] = React.useState<TranscriptState>({ kind: 'idle' })
  const [isErasing, setIsErasing] = React.useState(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: `phone-call-transcript:${phoneCallId}`,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const activeVersionId = activeTranscript?.versionId ?? null

  React.useEffect(() => {
    setSelectedVersion(null)
  }, [activeVersionId])

  React.useEffect(() => {
    if (!canView || !activeVersionId) {
      setState({ kind: 'idle' })
      return
    }
    let cancelled = false
    setState({ kind: 'loading' })
    const query = selectedVersion ? `?version=${selectedVersion}` : ''
    void apiCall<TranscriptResponse>(`/api/phone_calls/calls/${encodeURIComponent(phoneCallId)}/transcript${query}`)
      .then((response) => {
        if (cancelled) return
        if (!response.ok || !response.result) {
          setState({ kind: 'error', message: t('phone_calls.transcript.error', 'Failed to load the transcript') })
          return
        }
        setState({ kind: 'ready', data: response.result })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error', message: t('phone_calls.transcript.error', 'Failed to load the transcript') })
      })
    return () => {
      cancelled = true
    }
  }, [phoneCallId, activeVersionId, selectedVersion, canView, t])

  const handleErase = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('phone_calls.transcript.erase.confirmTitle', 'Erase transcript?'),
      text: t(
        'phone_calls.transcript.erase.confirmText',
        'Every transcript version of this call will be permanently deleted. This cannot be undone.',
      ),
      confirmText: t('phone_calls.transcript.erase.confirm', 'Erase'),
      cancelText: t('phone_calls.transcript.erase.cancel', 'Cancel'),
      variant: 'destructive',
    })
    if (!confirmed) return
    setIsErasing(true)
    try {
      await runMutation({
        // optimistic-lock-exempt: idempotent erasure of every append-only transcript version of the call — no concurrent record edit to guard
        operation: (requestHeaders) =>
          apiCallOrThrow(
            `/api/phone_calls/calls/${encodeURIComponent(phoneCallId)}/transcripts`,
            { method: 'DELETE', headers: requestHeaders ? { ...requestHeaders } : undefined },
            { errorMessage: t('phone_calls.transcript.erase.failed', 'Failed to erase the transcript') },
          ),
        headerMode: 'request-local',
        mutationPayload: { phoneCallId },
        context: {
          formId: `phone-call-transcript:${phoneCallId}`,
          resourceKind: PHONE_CALL_RESOURCE_KIND,
          resourceId: phoneCallId,
          retryLastMutation,
        },
      })
      flash(t('phone_calls.transcript.erase.success', 'Transcript erased'), 'success')
      onErased()
    } catch (error) {
      const message = error instanceof Error && error.message
        ? error.message
        : t('phone_calls.transcript.erase.failed', 'Failed to erase the transcript')
      flash(message, 'error')
    } finally {
      setIsErasing(false)
    }
  }, [confirm, onErased, phoneCallId, retryLastMutation, runMutation, t])

  const title = t('phone_calls.transcript.title', 'Transcript')

  if (!canView) {
    return (
      <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="phone-call-transcript">
        <SectionHeader title={title} />
        <p className="text-sm text-muted-foreground" data-testid="phone-call-transcript-denied">
          {t('phone_calls.transcript.noAccess', 'You do not have access to transcripts.')}
        </p>
      </section>
    )
  }

  const eraseAction = canErase && activeTranscript ? (
    <Button
      type="button"
      variant="destructive"
      size="sm"
      onClick={() => { void handleErase() }}
      disabled={isErasing}
      data-testid="phone-call-transcript-erase"
    >
      {t('phone_calls.transcript.erase.action', 'Erase transcript')}
    </Button>
  ) : undefined

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="phone-call-transcript">
      <SectionHeader
        title={title}
        count={activeTranscript ? activeTranscript.segmentCount : undefined}
        action={eraseAction}
      />
      {!activeTranscript ? (
        <TabEmptyState
          title={t('phone_calls.transcript.empty', 'No transcript')}
          description={t('phone_calls.transcript.emptyDescription', 'The provider has not delivered a transcript for this call.')}
        />
      ) : state.kind === 'loading' || state.kind === 'idle' ? (
        <LoadingMessage label={t('phone_calls.transcript.loading', 'Loading transcript…')} />
      ) : state.kind === 'error' ? (
        <ErrorMessage label={state.message} />
      ) : (
        <TranscriptBody
          data={state.data}
          onSelectVersion={(version) => setSelectedVersion(version)}
        />
      )}
      {ConfirmDialogElement}
    </section>
  )
}

function TranscriptBody({ data, onSelectVersion }: { data: TranscriptResponse; onSelectVersion: (version: number) => void }) {
  const t = useT()
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground" data-testid="phone-call-transcript-meta">
          {t('phone_calls.transcript.meta', 'Version {{version}} · {{createdAt}}', {
            version: String(data.version),
            createdAt: formatDateTime(data.createdAt) ?? '',
          })}
          {data.language ? ` · ${data.language}` : ''}
        </p>
        {data.versions.length > 1 ? (
          <Select value={String(data.version)} onValueChange={(value) => onSelectVersion(Number(value))}>
            <SelectTrigger
              className="w-48"
              aria-label={t('phone_calls.transcript.versionSelector', 'Transcript version')}
              data-testid="phone-call-transcript-version"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {data.versions.map((entry) => (
                <SelectItem key={entry.versionId} value={String(entry.version)}>
                  {entry.isActive
                    ? t('phone_calls.transcript.versionActive', 'Version {{version}} (current)', { version: String(entry.version) })
                    : t('phone_calls.transcript.versionOption', 'Version {{version}}', { version: String(entry.version) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
      <ol className="space-y-3">
        {data.segments.map((segment, index) => (
          <li key={`${segment.startSec}-${index}`} className="space-y-1" data-testid="phone-call-transcript-segment">
            <div className="flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {t(`phone_calls.detail.participants.role.${segment.role}`, segment.role)}
              </span>
              {segment.speaker ? <span>{segment.speaker}</span> : null}
              <span className="tabular-nums">{formatCallDuration(segment.startSec)}</span>
            </div>
            <p className="whitespace-pre-wrap text-sm">{segment.text}</p>
          </li>
        ))}
      </ol>
    </div>
  )
}

export default PhoneCallTranscriptSection
