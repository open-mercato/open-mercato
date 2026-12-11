import type { StatusMap } from '@open-mercato/ui/primitives/status-badge'

export const PHONE_CALL_DIRECTION_VALUES = ['inbound', 'outbound', 'internal', 'web', 'unknown'] as const
export const PHONE_CALL_STATUS_VALUES = ['new', 'ringing', 'answered', 'missed', 'failed', 'completed', 'unknown'] as const

export type PhoneCallStatusValue = typeof PHONE_CALL_STATUS_VALUES[number]

export function isPhoneCallStatus(value: string): value is PhoneCallStatusValue {
  return (PHONE_CALL_STATUS_VALUES as readonly string[]).includes(value)
}

export const PHONE_CALL_STATUS_TONE: StatusMap<PhoneCallStatusValue> = {
  completed: 'success',
  answered: 'success',
  ringing: 'warning',
  new: 'neutral',
  missed: 'error',
  failed: 'error',
  unknown: 'neutral',
}

export function formatCallDuration(seconds: number | null | undefined): string {
  if (seconds == null || Number.isNaN(seconds)) return '—'
  const total = Math.max(0, Math.floor(seconds))
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}
