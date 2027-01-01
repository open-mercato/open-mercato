/**
 * Step sub-status presentation — PURE (no React, no ORM).
 *
 * A sub-status is an open vocabulary: any external activity may report any key
 * matching `STEP_SUB_STATUS_PATTERN`. Known keys get translated labels under
 * `workflows.stepSubStatus.<key>`; an unknown key still renders, humanized, so
 * a new reporter never shows a raw key or nothing at all.
 */

export const KNOWN_STEP_SUB_STATUSES = [
  'queued',
  'dialing',
  'ringing',
  'on_call',
  'ending',
  'waiting_for_reply',
  'processing',
  'retrying',
] as const

export type KnownStepSubStatus = (typeof KNOWN_STEP_SUB_STATUSES)[number]

export function isKnownStepSubStatus(value: string): value is KnownStepSubStatus {
  return (KNOWN_STEP_SUB_STATUSES as readonly string[]).includes(value)
}

export function humanizeStepSubStatus(value: string): string {
  const words = value.trim().split(/[_.\-\s]+/).filter((word) => word.length > 0)
  if (words.length === 0) return value
  const sentence = words.join(' ').toLowerCase()
  return sentence.charAt(0).toUpperCase() + sentence.slice(1)
}

export const STEP_SUB_STATUS_CUSTOM_KEY = 'workflows.stepSubStatus.custom'

export function stepSubStatusI18nKey(value: string): string {
  return `workflows.stepSubStatus.${value}`
}

export type StepSubStatusDescriptor = { key: string; fallback: string; params?: Record<string, string> }

/**
 * Translation descriptor — the resolver never sees a locale. An unknown key is
 * routed through ONE declared message (`workflows.stepSubStatus.custom`, which
 * wraps the humanized key) instead of a dynamic key no locale declares.
 */
export function describeStepSubStatus(value: string | null | undefined): StepSubStatusDescriptor | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const humanized = humanizeStepSubStatus(trimmed)
  if (isKnownStepSubStatus(trimmed)) return { key: stepSubStatusI18nKey(trimmed), fallback: humanized }
  return { key: STEP_SUB_STATUS_CUSTOM_KEY, fallback: '{label}', params: { label: humanized } }
}

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export function formatStepSubStatus(value: string | null | undefined, t: Translate): string | null {
  const descriptor = describeStepSubStatus(value)
  if (!descriptor) return null
  return t(descriptor.key, descriptor.fallback, descriptor.params)
}
