'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import {
  PhoneCallTranscriptSection,
  type ActiveTranscriptSummary,
} from '@open-mercato/core/modules/phone_calls/components/PhoneCallTranscriptSection'

const ACCESS_FEATURES = ['phone_calls.view', 'phone_calls.transcript.view', 'agent_orchestrator.trace.view']

export type ConversationAccess = { resolved: boolean; canViewCall: boolean; canViewTranscript: boolean; canViewTrace: boolean }

export function useConversationAccess(): ConversationAccess {
  const [access, setAccess] = React.useState<ConversationAccess>({ resolved: false, canViewCall: false, canViewTranscript: false, canViewTrace: false })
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

export function TranscriptBlock({ phoneCallId, canView }: { phoneCallId: string; canView: boolean }) {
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
