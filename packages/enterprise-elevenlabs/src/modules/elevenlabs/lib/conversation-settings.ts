import type { ElevenLabsConversationStatus } from '../data/entities'

export const ELEVENLABS_RUNNER_KEY = 'elevenlabs'
export const ELEVENLABS_MAX_CONCURRENT_ENV = 'OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS'
export const ELEVENLABS_DEFAULT_MAX_CONCURRENT = 5
const MAX_CONCURRENT_CEILING = 500

/** Slack after the maximum call duration for the post-call webhook (or its fallback) to settle the run. */
export const ELEVENLABS_SETTLEMENT_GRACE_SECONDS = 5 * 60
/** Delay of the post-call fallback fetch after the browser reported the end of the call. */
export const ELEVENLABS_POST_CALL_FALLBACK_DELAY_MS = 2 * 60 * 1000

export const ACTIVE_CONVERSATION_STATUSES: readonly ElevenLabsConversationStatus[] = ['requested', 'in_progress', 'ending']
export const TERMINAL_CONVERSATION_STATUSES: readonly ElevenLabsConversationStatus[] = [
  'completed',
  'declined',
  'missed',
  'failed',
  'expired',
]

/**
 * The conversation state machine. `failed` / `expired` may still become `completed`: a post-call
 * webhook that arrives after the run timed out records the call (the AO run itself never changes).
 */
export const CONVERSATION_TRANSITIONS: Readonly<Record<ElevenLabsConversationStatus, readonly ElevenLabsConversationStatus[]>> = {
  requested: ['in_progress', 'declined', 'missed', 'failed', 'expired'],
  in_progress: ['ending', 'completed', 'failed', 'expired'],
  ending: ['completed', 'failed', 'expired'],
  completed: [],
  declined: [],
  missed: [],
  failed: ['completed'],
  expired: ['completed'],
}

/**
 * Live call phases reported on `agent_orchestrator.run.progress` (`phase`, mirrored in `status`) while
 * the AO run waits: `ringing` when the conversation is requested, `on_call` once the invitee accepted,
 * `ending` after the browser reported the end of the call (the post-call webhook settles the run).
 */
export const ELEVENLABS_CALL_PHASES = ['ringing', 'on_call', 'ending'] as const
export type ElevenLabsCallPhase = (typeof ELEVENLABS_CALL_PHASES)[number]

const CALL_PHASE_BY_STATUS: Partial<Record<ElevenLabsConversationStatus, ElevenLabsCallPhase>> = {
  requested: 'ringing',
  in_progress: 'on_call',
  ending: 'ending',
}

export function isElevenLabsCallPhase(value: unknown): value is ElevenLabsCallPhase {
  return typeof value === 'string' && (ELEVENLABS_CALL_PHASES as readonly string[]).includes(value)
}

/** The live call phase of an active conversation, `null` once it is terminal. */
export function callPhaseForStatus(status: string): ElevenLabsCallPhase | null {
  return CALL_PHASE_BY_STATUS[status as ElevenLabsConversationStatus] ?? null
}

/** The `run.progress` payload of a call phase (no PII: ids and the phase only). */
export function buildCallPhaseProgress(
  phase: ElevenLabsCallPhase,
  conversationId: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { ...extra, phase, status: phase, externalRunner: ELEVENLABS_RUNNER_KEY, conversationId }
}

export function isActiveConversationStatus(status: string): boolean {
  return (ACTIVE_CONVERSATION_STATUSES as readonly string[]).includes(status)
}

export function isTransitionAllowed(from: ElevenLabsConversationStatus, to: ElevenLabsConversationStatus): boolean {
  return CONVERSATION_TRANSITIONS[from]?.includes(to) ?? false
}

export function resolveMaxConcurrentConversations(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env[ELEVENLABS_MAX_CONCURRENT_ENV] ?? '', 10)
  if (!Number.isFinite(parsed) || parsed < 1) return ELEVENLABS_DEFAULT_MAX_CONCURRENT
  return Math.min(parsed, MAX_CONCURRENT_CEILING)
}

export type ConversationTimeline = {
  requestedAt: Date
  ringDeadline: Date
  callDeadline: Date
}

/**
 * Deadlines of a new conversation: it must be answered within the ring timeout, and the AO run may
 * wait until ring timeout + max duration + grace. The AO deadline is only a backstop: the package's
 * ring-timeout job and the post-call fallback settle the run first.
 */
export function computeConversationTimeline(
  binding: { ringTimeoutSeconds: number; maxDurationSeconds: number },
  now: Date = new Date(),
): ConversationTimeline {
  const ringDeadline = new Date(now.getTime() + binding.ringTimeoutSeconds * 1000)
  const callDeadline = new Date(
    ringDeadline.getTime() + (binding.maxDurationSeconds + ELEVENLABS_SETTLEMENT_GRACE_SECONDS) * 1000,
  )
  return { requestedAt: now, ringDeadline, callDeadline }
}

/** Deadline once answered: the call may last `maxDurationSeconds`, plus grace for the post-call report. */
export function computeAnsweredDeadline(binding: { maxDurationSeconds: number }, answeredAt: Date): Date {
  return new Date(answeredAt.getTime() + (binding.maxDurationSeconds + ELEVENLABS_SETTLEMENT_GRACE_SECONDS) * 1000)
}
