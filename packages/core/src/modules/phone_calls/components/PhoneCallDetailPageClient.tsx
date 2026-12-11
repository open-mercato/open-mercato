"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { ErrorMessage, LoadingMessage, RecordNotFoundState, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { extensionPoints } from '../extension-points'
import { PHONE_CALL_STATUS_TONE, formatCallDuration, isPhoneCallStatus } from '../lib/presentation'
import { PhoneCallTranscriptSection, type ActiveTranscriptSummary } from './PhoneCallTranscriptSection'

export type PhoneCallDetail = {
  id: string
  organizationId: string
  tenantId: string
  providerKey: string
  integrationId: string | null
  externalCallId: string
  externalConversationId: string | null
  direction: string
  status: string
  startedAt: string | null
  answeredAt: string | null
  endedAt: string | null
  durationSeconds: number | null
  hasRecording: boolean
  ingestStatus: string
  lastIngestedAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

export type PhoneCallDetailParticipant = {
  id: string
  role: string
  providerParticipantId: string | null
  displayName: string | null
  phoneNumber: string | null
  email: string | null
}

export type PhoneCallDetailResponse = {
  call: PhoneCallDetail
  participants: PhoneCallDetailParticipant[]
  activeTranscript: ActiveTranscriptSummary | null
}

type FeatureCheckResponse = { ok?: boolean; granted?: string[] }

type TranscriptAccess = { resolved: boolean; canView: boolean; canErase: boolean }

const TRANSCRIPT_FEATURES = ['phone_calls.transcript.view', 'phone_calls.manage']

export type PhoneCallDetailInjectionContext = {
  phoneCallId: string
  providerKey: string
  reload: () => void
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'notFound' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: PhoneCallDetailResponse }

function DetailField({ label, value, testId }: { label: string; value: React.ReactNode; testId?: string }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{value}</dd>
    </div>
  )
}

export function PhoneCallDetailPageClient({ phoneCallId }: { phoneCallId: string }) {
  const t = useT()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [reloadToken, setReloadToken] = React.useState(0)
  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])
  const [transcriptAccess, setTranscriptAccess] = React.useState<TranscriptAccess>({ resolved: false, canView: false, canErase: false })

  React.useEffect(() => {
    let cancelled = false
    void apiCall<FeatureCheckResponse>(
      '/api/auth/feature-check',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: TRANSCRIPT_FEATURES }),
      },
      { fallback: { ok: false, granted: [] } },
    )
      .then((response) => {
        if (cancelled) return
        if (!response.ok) {
          setTranscriptAccess({ resolved: true, canView: false, canErase: false })
          return
        }
        const granted = Array.isArray(response.result?.granted) ? response.result.granted : []
        const allGranted = response.result?.ok === true
        const canView = allGranted || hasFeature(granted, 'phone_calls.transcript.view')
        setTranscriptAccess({ resolved: true, canView, canErase: canView && (allGranted || hasFeature(granted, 'phone_calls.manage')) })
      })
      .catch(() => {
        if (!cancelled) setTranscriptAccess({ resolved: true, canView: false, canErase: false })
      })
    return () => {
      cancelled = true
    }
  }, [])

  useAppEvent('phone_calls.transcript.*', (event) => {
    const payload = event.payload as { phoneCallId?: string } | undefined
    if (payload?.phoneCallId === phoneCallId) reload()
  }, [phoneCallId, reload])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      if (!phoneCallId) {
        setState({ kind: 'notFound' })
        return
      }
      const response = await apiCall<PhoneCallDetailResponse>(
        `/api/phone_calls/calls/${encodeURIComponent(phoneCallId)}`,
      ).catch(() => null)
      if (cancelled) return
      if (!response) {
        setState({ kind: 'error', message: t('phone_calls.detail.error', 'Failed to load the phone call') })
        return
      }
      if (response.status === 404) {
        setState({ kind: 'notFound' })
        return
      }
      if (!response.ok || !response.result?.call) {
        setState({ kind: 'error', message: t('phone_calls.detail.error', 'Failed to load the phone call') })
        return
      }
      setState({
        kind: 'ready',
        data: {
          call: response.result.call,
          participants: Array.isArray(response.result.participants) ? response.result.participants : [],
          activeTranscript: response.result.activeTranscript ?? null,
        },
      })
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [phoneCallId, reloadToken, t])

  const injectionContext = React.useMemo<PhoneCallDetailInjectionContext | null>(() => {
    if (state.kind !== 'ready') return null
    return { phoneCallId: state.data.call.id, providerKey: state.data.call.providerKey, reload }
  }, [state, reload])

  if (state.kind === 'loading') {
    return <LoadingMessage label={t('phone_calls.detail.loading', 'Loading phone call…')} />
  }
  if (state.kind === 'notFound') {
    return (
      <RecordNotFoundState
        label={t('phone_calls.detail.notFound', 'Phone call not found')}
        description={t('phone_calls.detail.notFoundDescription', 'The call does not exist or belongs to an organization you cannot access.')}
        backHref="/backend/phone_calls"
        backLabel={t('phone_calls.detail.backToList', 'Back to phone calls')}
      />
    )
  }
  if (state.kind === 'error') {
    return <ErrorMessage label={state.message} />
  }

  const { call, participants } = state.data
  const direction = t(`phone_calls.calls.direction.${call.direction}`, call.direction)
  const statusLabel = t(`phone_calls.calls.status.${call.status}`, call.status)
  const dash = '—'

  return (
    <div className="space-y-6" data-testid="phone-call-detail">
      <FormHeader
        mode="detail"
        backHref="/backend/phone_calls"
        backLabel={t('phone_calls.detail.backToList', 'Back to phone calls')}
        entityTypeLabel={t('phone_calls.detail.entityType', 'Phone call')}
        title={call.externalCallId}
        subtitle={t('phone_calls.detail.subtitle', '{{direction}} call via {{provider}}', {
          direction,
          provider: call.providerKey,
        })}
        statusBadge={
          <StatusBadge variant={PHONE_CALL_STATUS_TONE[isPhoneCallStatus(call.status) ? call.status : 'unknown']} dot>
            {statusLabel}
          </StatusBadge>
        }
      />

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <SectionHeader title={t('phone_calls.detail.sections.overview', 'Overview')} />
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <DetailField testId="phone-call-direction" label={t('phone_calls.calls.columns.direction', 'Direction')} value={direction} />
          <DetailField testId="phone-call-provider" label={t('phone_calls.calls.columns.provider', 'Provider')} value={call.providerKey} />
          <DetailField label={t('phone_calls.calls.columns.started', 'Started')} value={formatDateTime(call.startedAt) ?? dash} />
          <DetailField
            testId="phone-call-duration"
            label={t('phone_calls.calls.columns.duration', 'Duration')}
            value={<span className="tabular-nums">{formatCallDuration(call.durationSeconds)}</span>}
          />
          <DetailField label={t('phone_calls.detail.fields.answeredAt', 'Answered')} value={formatDateTime(call.answeredAt) ?? dash} />
          <DetailField label={t('phone_calls.detail.fields.endedAt', 'Ended')} value={formatDateTime(call.endedAt) ?? dash} />
          <DetailField
            label={t('phone_calls.detail.fields.conversationId', 'Conversation ID')}
            value={call.externalConversationId || dash}
          />
          <DetailField
            label={t('phone_calls.calls.columns.ingestStatus', 'Ingest')}
            value={t(`phone_calls.calls.ingestStatus.${call.ingestStatus}`, call.ingestStatus)}
          />
        </dl>
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="phone-call-participants">
        <SectionHeader title={t('phone_calls.detail.sections.participants', 'Participants')} count={participants.length} />
        {participants.length === 0 ? (
          <TabEmptyState
            title={t('phone_calls.detail.participants.empty', 'No participants recorded')}
            description={t('phone_calls.detail.participants.emptyDescription', 'The provider did not report who took part in this call.')}
          />
        ) : (
          <ul className="divide-y divide-border">
            {participants.map((participant) => (
              <li key={participant.id} className="flex flex-wrap items-center justify-between gap-2 py-3" data-testid="phone-call-participant">
                <div className="min-w-0 space-y-1">
                  <p className="truncate text-sm font-medium">
                    {participant.displayName || participant.phoneNumber || participant.email || t('phone_calls.detail.participants.anonymous', 'Unknown participant')}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[participant.phoneNumber, participant.email].filter((value): value is string => Boolean(value)).join(' · ') || dash}
                  </p>
                </div>
                <span className="text-xs text-muted-foreground">
                  {t(`phone_calls.detail.participants.role.${participant.role}`, participant.role)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {transcriptAccess.resolved ? (
        <PhoneCallTranscriptSection
          phoneCallId={call.id}
          activeTranscript={state.data.activeTranscript}
          canView={transcriptAccess.canView}
          canErase={transcriptAccess.canErase}
          onErased={reload}
        />
      ) : null}

      <InjectionSpot
        spotId={extensionPoints.hosts.callSections.spotId}
        context={injectionContext}
        data={state.data}
      />
    </div>
  )
}

export default PhoneCallDetailPageClient
