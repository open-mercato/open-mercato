'use client'

import * as React from 'react'
import Link from 'next/link'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { TestCallPanel } from '../../../components/TestCallPanel'
import type { BindingItem, BindingListResponse } from '../../../components/types'
import { ELEVENLABS_RUNNER_KEY } from '../../../lib/conversation-settings'

type VoiceTabContext = { agentId?: string | null; runtime?: string | null; externalRunner?: string | null }

/**
 * "Voice" tab on the AO agent detail page (`agent_orchestrator.agent.detail:tabs`): test calls for
 * the ElevenLabs bindings that run this agent. Agents on other runtimes get a short note.
 */
export default function VoiceTabWidget(props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>) {
  const t = useT()
  const context = (props.context ?? {}) as VoiceTabContext
  const agentId = context.agentId ?? null
  const isElevenLabsAgent = context.runtime === 'external' && context.externalRunner === ELEVENLABS_RUNNER_KEY
  const [bindings, setBindings] = React.useState<BindingItem[] | null>(null)
  const [failed, setFailed] = React.useState(false)
  const [selectedId, setSelectedId] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!isElevenLabsAgent || !agentId) return
    let cancelled = false
    void (async () => {
      const response = await apiCall<BindingListResponse>('/api/elevenlabs/bindings?pageSize=100')
      if (cancelled) return
      if (!response.ok || !response.result) {
        setFailed(true)
        return
      }
      const matching = response.result.items.filter((item) => item.aoAgentId === agentId)
      setBindings(matching)
      setSelectedId((current) => current ?? matching.find((item) => item.isActive)?.id ?? null)
    })()
    return () => {
      cancelled = true
    }
  }, [agentId, isElevenLabsAgent])

  if (!isElevenLabsAgent) {
    return (
      <Alert status="information">
        <AlertDescription>{t('elevenlabs.voiceTab.notElevenLabs', 'This agent does not run on ElevenLabs, so it has no voice test calls.')}</AlertDescription>
      </Alert>
    )
  }
  if (failed) return <ErrorMessage label={t('elevenlabs.voiceTab.loadFailed', 'Could not load the ElevenLabs bindings.')} />
  if (!bindings) return <LoadingMessage label={t('elevenlabs.voiceTab.loading', 'Loading ElevenLabs bindings…')} />
  if (bindings.length === 0) {
    return (
      <Alert status="information">
        <AlertDescription>
          {t('elevenlabs.voiceTab.noBindings', 'No ElevenLabs agent is bound to this agent yet.')}{' '}
          <Link className="underline" href="/backend/integrations/elevenlabs">
            {t('elevenlabs.voiceTab.openIntegration', 'Open the ElevenLabs integration')}
          </Link>
        </AlertDescription>
      </Alert>
    )
  }

  const selected = bindings.find((item) => item.id === selectedId) ?? null
  return (
    <div className="space-y-4" data-testid="elevenlabs-voice-tab">
      {bindings.length > 1 ? (
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('elevenlabs.voiceTab.bindings', 'ElevenLabs bindings')}>
          {bindings.map((item) => (
            <Button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={item.id === selectedId}
              variant={item.id === selectedId ? 'default' : 'outline'}
              disabled={!item.isActive}
              onClick={() => setSelectedId(item.id)}
            >
              {item.name}
            </Button>
          ))}
        </div>
      ) : null}
      {selected ? (
        <TestCallPanel key={selected.id} bindingId={selected.id} disabled={!selected.isActive} />
      ) : (
        <Alert status="information">
          <AlertDescription>{t('elevenlabs.voiceTab.noActiveBinding', 'Activate a binding to make a test call.')}</AlertDescription>
        </Alert>
      )}
    </div>
  )
}
