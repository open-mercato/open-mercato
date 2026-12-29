import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import {
  callPhaseForStatus,
  isElevenLabsCallPhase,
  type ElevenLabsCallPhase,
} from '../lib/conversation-settings'
import { conversationStatusTone } from './conversationPresentation'

/** What the workflow run panel shows for a voice conversation: a live phase or the final status. */
export type CallStatusView =
  | { kind: 'phase'; phase: ElevenLabsCallPhase }
  | { kind: 'final'; status: string }

export function callStatusFromConversationStatus(status: string): CallStatusView {
  const phase = callPhaseForStatus(status)
  return phase ? { kind: 'phase', phase } : { kind: 'final', status }
}

/**
 * Reads a live call phase from an `agent_orchestrator.run.progress` bridge payload for the given run.
 * Tool-call progress of the same run (`phase: 'started' | 'finished'`) is not a call phase and is ignored.
 */
export function callPhaseFromProgress(payload: Record<string, unknown> | null | undefined, runId: string): ElevenLabsCallPhase | null {
  if (!payload || payload.runId !== runId) return null
  return isElevenLabsCallPhase(payload.phase) ? payload.phase : null
}

const PHASE_TONE: Record<ElevenLabsCallPhase, StatusBadgeVariant> = {
  ringing: 'info',
  on_call: 'info',
  ending: 'warning',
}

export function callStatusTone(view: CallStatusView): StatusBadgeVariant {
  return view.kind === 'phase' ? PHASE_TONE[view.phase] : conversationStatusTone(view.status)
}

export function callStatusLabelKey(view: CallStatusView): string {
  return view.kind === 'phase'
    ? `elevenlabs.workflowCallStatus.phase.${view.phase}`
    : `elevenlabs.conversations.status.${view.status}`
}

const PHASE_FALLBACK: Record<ElevenLabsCallPhase, string> = {
  ringing: 'Ringing',
  on_call: 'On call',
  ending: 'Ending call',
}

export function callStatusFallbackLabel(view: CallStatusView): string {
  return view.kind === 'phase' ? PHASE_FALLBACK[view.phase] : view.status
}
