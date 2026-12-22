'use client'

import * as React from 'react'
import { Mic, MicOff, Phone, PhoneOff, Send, Wrench } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { describeApiError } from './messages'
import { useElevenLabsMutation } from './useElevenLabsMutation'
import type { ApiErrorBody } from './types'
import type { VoiceSessionHandle, VoiceToolEvent, VoiceTranscriptEntry } from './voiceSession'

type Phase = 'idle' | 'starting' | 'connecting' | 'live' | 'ended' | 'failed'

type StartResponse = { ok: boolean; id: string; runId: string } & ApiErrorBody
type AcceptResponse = {
  ok: boolean
  conversationToken: string
  remoteConversationId: string
  dynamicVariables: Record<string, string | number | boolean>
} & ApiErrorBody

type Props = {
  bindingId: string
  disabled?: boolean
}

const PHASE_VARIANT: Record<Phase, StatusBadgeVariant> = {
  idle: 'neutral',
  starting: 'info',
  connecting: 'info',
  live: 'success',
  ended: 'neutral',
  failed: 'error',
}

/**
 * Browser test call for a binding: starts a conversation for the current user, accepts it, and
 * opens the ElevenLabs session with the OM-minted token. Shows the live transcript and the tool
 * calls the agent makes. Without microphone access it falls back to a text conversation. The SDK
 * is loaded only when the user presses "Start call".
 */
export function TestCallPanel({ bindingId, disabled = false }: Props) {
  const t = useT()
  const { post } = useElevenLabsMutation('elevenlabs.test-call')
  const [phase, setPhase] = React.useState<Phase>('idle')
  const [mode, setMode] = React.useState<'voice' | 'text' | null>(null)
  const [agentSpeaking, setAgentSpeaking] = React.useState(false)
  const [transcript, setTranscript] = React.useState<VoiceTranscriptEntry[]>([])
  const [toolEvents, setToolEvents] = React.useState<VoiceToolEvent[]>([])
  const [errorText, setErrorText] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState('')
  const sessionRef = React.useRef<VoiceSessionHandle | null>(null)
  const conversationIdRef = React.useRef<string | null>(null)
  const endedRef = React.useRef(false)

  const reportEnded = React.useCallback(async () => {
    const conversationId = conversationIdRef.current
    if (!conversationId || endedRef.current) return
    endedRef.current = true
    await post(`/api/elevenlabs/conversations/${encodeURIComponent(conversationId)}/client-ended`, {})
  }, [post])

  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const session = sessionRef.current
      sessionRef.current = null
      if (session) void session.end().catch(() => undefined)
    }
  }, [])

  const start = React.useCallback(async () => {
    setErrorText(null)
    setTranscript([])
    setToolEvents([])
    setMode(null)
    endedRef.current = false
    conversationIdRef.current = null
    setPhase('starting')

    const started = await post<StartResponse>('/api/elevenlabs/conversations/start', { bindingId, channel: 'browser' })
    if (!started.ok || !started.result?.id) {
      setErrorText(describeApiError(started.result, t, 'elevenlabs.testCall.startFailed', 'The test call could not be started.'))
      setPhase('failed')
      return
    }
    const conversationId = started.result.id
    conversationIdRef.current = conversationId
    if (!mountedRef.current) return

    const accepted = await post<AcceptResponse>(`/api/elevenlabs/conversations/${encodeURIComponent(conversationId)}/accept`, {})
    if (!accepted.ok || !accepted.result?.conversationToken) {
      setErrorText(describeApiError(accepted.result, t, 'elevenlabs.testCall.acceptFailed', 'The call could not be connected.'))
      setPhase('failed')
      return
    }

    if (!mountedRef.current) {
      void reportEnded()
      return
    }
    setPhase('connecting')
    try {
      const { requestMicrophone, startVoiceSession } = await import('./voiceSession')
      const microphone = await requestMicrophone()
      const session = await startVoiceSession({
        conversationToken: accepted.result.conversationToken,
        dynamicVariables: accepted.result.dynamicVariables ?? {},
        textOnly: !microphone,
        callbacks: {
          onTranscript: (entry) => setTranscript((previous) => [...previous, entry]),
          onToolEvent: (event) => setToolEvents((previous) => [...previous, event]),
          onStatus: (status) => {
            if (status === 'connected') setPhase('live')
          },
          onAgentMode: setAgentSpeaking,
          onError: () => setErrorText(t('elevenlabs.testCall.sessionError', 'The voice session reported an error.')),
          onEnded: () => {
            sessionRef.current = null
            setPhase((current) => (current === 'failed' ? current : 'ended'))
            setAgentSpeaking(false)
            void reportEnded()
          },
        },
      })
      if (!mountedRef.current) {
        void session.end().catch(() => undefined)
        void reportEnded()
        return
      }
      sessionRef.current = session
      setMode(session.mode)
      setPhase('live')
    } catch {
      setErrorText(t('elevenlabs.testCall.connectFailed', 'Could not connect to ElevenLabs from this browser.'))
      setPhase('failed')
      void reportEnded()
    }
  }, [bindingId, post, reportEnded, t])

  const end = React.useCallback(async () => {
    const session = sessionRef.current
    sessionRef.current = null
    if (session) await session.end().catch(() => undefined)
    setPhase('ended')
    setAgentSpeaking(false)
    await reportEnded()
  }, [reportEnded])

  const sendText = React.useCallback(() => {
    const text = draft.trim()
    if (!text || !sessionRef.current) return
    sessionRef.current.sendText(text)
    setTranscript((previous) => [...previous, { id: `local-${Date.now()}`, role: 'user', text }])
    setDraft('')
  }, [draft])

  const busy = phase === 'starting' || phase === 'connecting'
  const live = phase === 'live'
  const phaseLabel: Record<Phase, string> = {
    idle: t('elevenlabs.testCall.phase.idle', 'Ready'),
    starting: t('elevenlabs.testCall.phase.starting', 'Starting…'),
    connecting: t('elevenlabs.testCall.phase.connecting', 'Connecting…'),
    live: agentSpeaking ? t('elevenlabs.testCall.phase.speaking', 'Agent speaking') : t('elevenlabs.testCall.phase.live', 'On call'),
    ended: t('elevenlabs.testCall.phase.ended', 'Call ended'),
    failed: t('elevenlabs.testCall.phase.failed', 'Call failed'),
  }

  return (
    <div className="space-y-4" data-testid="elevenlabs-test-call">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge variant={PHASE_VARIANT[phase]} dot>
          {phaseLabel[phase]}
        </StatusBadge>
        {mode === 'text' ? (
          <span className="flex items-center gap-1 text-sm text-muted-foreground">
            <MicOff className="size-4" />
            {t('elevenlabs.testCall.textMode', 'Text mode')}
          </span>
        ) : null}
        {mode === 'voice' ? (
          <span className="flex items-center gap-1 text-sm text-muted-foreground">
            <Mic className="size-4" />
            {t('elevenlabs.testCall.voiceMode', 'Voice')}
          </span>
        ) : null}
        <div className="ml-auto flex gap-2">
          {live ? (
            <Button type="button" variant="destructive" onClick={() => void end()} data-testid="elevenlabs-test-call-end">
              <PhoneOff className="size-4" />
              {t('elevenlabs.testCall.end', 'End call')}
            </Button>
          ) : (
            <Button type="button" onClick={() => void start()} disabled={disabled || busy} data-testid="elevenlabs-test-call-start">
              <Phone className="size-4" />
              {t('elevenlabs.testCall.start', 'Start call')}
            </Button>
          )}
        </div>
      </div>

      {mode === 'text' ? (
        <Alert status="information">
          <AlertTitle>{t('elevenlabs.testCall.micDeniedTitle', 'Microphone unavailable')}</AlertTitle>
          <AlertDescription>
            {t('elevenlabs.testCall.micDeniedBody', 'The browser did not grant microphone access, so this call continues as text messages.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {errorText ? (
        <Alert status="error">
          <AlertDescription>{errorText}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-4 md:grid-cols-3">
        <section className="space-y-2 md:col-span-2">
          <h3 className="text-sm font-medium">{t('elevenlabs.testCall.transcript', 'Transcript')}</h3>
          <ol className="max-h-80 space-y-2 overflow-y-auto rounded-md border p-3 text-sm" data-testid="elevenlabs-test-call-transcript">
            {transcript.length === 0 ? (
              <li className="text-muted-foreground">{t('elevenlabs.testCall.transcriptEmpty', 'The conversation appears here once the call starts.')}</li>
            ) : (
              transcript.map((entry) => (
                <li key={entry.id} className="space-y-0.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    {entry.role === 'user' ? t('elevenlabs.testCall.you', 'You') : t('elevenlabs.testCall.agent', 'Agent')}
                  </span>
                  <p>{entry.text}</p>
                </li>
              ))
            )}
          </ol>
          {live && mode === 'text' ? (
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                sendText()
              }}
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={t('elevenlabs.testCall.messagePlaceholder', 'Type a message…')}
                aria-label={t('elevenlabs.testCall.messagePlaceholder', 'Type a message…')}
              />
              <Button type="submit" disabled={!draft.trim()}>
                <Send className="size-4" />
                {t('elevenlabs.testCall.send', 'Send')}
              </Button>
            </form>
          ) : null}
        </section>
        <section className="space-y-2">
          <h3 className="text-sm font-medium">{t('elevenlabs.testCall.tools', 'Tool calls')}</h3>
          <ul className="max-h-80 space-y-2 overflow-y-auto rounded-md border p-3 text-sm" data-testid="elevenlabs-test-call-tools">
            {toolEvents.length === 0 ? (
              <li className="text-muted-foreground">{t('elevenlabs.testCall.toolsEmpty', 'No tool calls yet.')}</li>
            ) : (
              toolEvents.map((event) => (
                <li key={event.id} className="flex items-center gap-2">
                  <Wrench className="size-4 text-muted-foreground" />
                  <code className="text-xs">{event.toolName}</code>
                  <StatusBadge variant={event.phase === 'requested' ? 'info' : event.isError ? 'error' : 'success'}>
                    {event.phase === 'requested'
                      ? t('elevenlabs.testCall.toolRequested', 'called')
                      : event.isError
                        ? t('elevenlabs.testCall.toolFailed', 'failed')
                        : t('elevenlabs.testCall.toolDone', 'done')}
                  </StatusBadge>
                </li>
              ))
            )}
          </ul>
        </section>
      </div>
    </div>
  )
}
