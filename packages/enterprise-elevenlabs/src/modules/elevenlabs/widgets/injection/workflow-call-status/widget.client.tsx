'use client'

import * as React from 'react'
import Link from 'next/link'
import { PhoneCall } from 'lucide-react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { conversationHref, type ConversationListResponse } from '../../../components/conversationPresentation'
import {
  callPhaseFromProgress,
  callStatusFallbackLabel,
  callStatusFromConversationStatus,
  callStatusLabelKey,
  callStatusTone,
  type CallStatusView,
} from '../../../components/callStatus'

/** Context of the `workflows.instance.step:deferred-agent` spot (structural: workflows owns the contract). */
export type DeferredAgentSpotContext = {
  runId?: string | null
  state?: string | null
  stepId?: string | null
  instanceId?: string | null
  placement?: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type CallState = { conversationId: string; view: CallStatusView }

/**
 * Live call status next to a workflow step that waits for an ElevenLabs voice conversation: "Ringing",
 * "On call", "Ending call", then the final status. The conversation is looked up by the AO run id the
 * workflow shows; `agent_orchestrator.run.progress` call phases update it live. Renders nothing for a
 * run that is not an ElevenLabs conversation.
 */
export default function WorkflowCallStatusWidget({ context }: InjectionWidgetComponentProps<DeferredAgentSpotContext, unknown>) {
  const t = useT()
  const runId = typeof context?.runId === 'string' && UUID_RE.test(context.runId) ? context.runId : null
  const [call, setCall] = React.useState<CallState | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)

  React.useEffect(() => {
    if (!runId) return
    let cancelled = false
    const params = new URLSearchParams({ agentRunId: runId, pageSize: '1' })
    apiCall<ConversationListResponse>(`/api/elevenlabs/conversations?${params.toString()}`)
      .then((response) => {
        if (cancelled || !response.ok) return
        const item = response.result?.items?.[0]
        setCall(item ? { conversationId: item.id, view: callStatusFromConversationStatus(item.status) } : null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [runId, reloadToken])

  useAppEvent(
    'agent_orchestrator.run.progress',
    (event) => {
      if (!runId) return
      const phase = callPhaseFromProgress(event.payload, runId)
      if (!phase) return
      setCall((current) => (current ? { ...current, view: { kind: 'phase', phase } } : current))
      setReloadToken((value) => value + 1)
    },
    [runId],
  )

  useAppEvent(
    'agent_orchestrator.run.completed',
    (event) => {
      if (runId && event.payload?.runId === runId) setReloadToken((value) => value + 1)
    },
    [runId],
  )

  if (!runId || !call) return null
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-sm"
      data-testid="elevenlabs-workflow-call-status"
      data-call-status={call.view.kind === 'phase' ? call.view.phase : call.view.status}
    >
      <PhoneCall className="size-4 text-muted-foreground" aria-hidden="true" />
      <span className="text-muted-foreground">{t('elevenlabs.workflowCallStatus.label', 'Voice call')}</span>
      <StatusBadge variant={callStatusTone(call.view)} dot>
        {t(callStatusLabelKey(call.view), callStatusFallbackLabel(call.view))}
      </StatusBadge>
      <Link className="text-sm text-primary underline-offset-4 hover:underline" href={conversationHref(call.conversationId)}>
        {t('elevenlabs.workflowCallStatus.open', 'Open conversation')}
      </Link>
    </div>
  )
}
