/**
 * Human-readable run-log lines — PURE.
 *
 * Any `WorkflowEvent.eventData` MAY carry an optional `message` string (the
 * run-log convention: written verbatim by `STEP_PROGRESS` reports, and by any
 * future writer that wants an operator-readable line). The timeline renders it
 * under the event badge. Absent everywhere it was never written, so every
 * pre-existing event renders exactly as before.
 */

export const RUN_LOG_MESSAGE_MAX_LENGTH = 500

export type RunLogLine = {
  message: string | null
  stepId: string | null
  subStatus: string | null
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function describeRunLogLine(eventData: unknown): RunLogLine | null {
  if (!eventData || typeof eventData !== 'object' || Array.isArray(eventData)) return null
  const record = eventData as Record<string, unknown>
  const rawMessage = readString(record, 'message')
  const message = rawMessage && rawMessage.length > RUN_LOG_MESSAGE_MAX_LENGTH
    ? `${rawMessage.slice(0, RUN_LOG_MESSAGE_MAX_LENGTH)}…`
    : rawMessage
  const subStatus = readString(record, 'subStatus')
  if (!message && !subStatus) return null
  return {
    message,
    stepId: readString(record, 'stepId'),
    subStatus,
  }
}
