import crypto from 'node:crypto'
import type { DataExitSubjectAction } from '../../../lib/data-exit-subject-contract'

const DEFAULT_CONFIRMATION_PHRASES: Record<DataExitSubjectAction, string> = {
  export: 'CONFIRM EXPORT',
  anonymize: 'CONFIRM ANONYMIZE',
  hard_delete: 'CONFIRM PERMANENT ERASURE',
}

export function resolveConfirmationPhrase(
  action: DataExitSubjectAction,
  translate?: (key: string, fallback: string) => string,
): string {
  const fallback = DEFAULT_CONFIRMATION_PHRASES[action]
  if (!translate) return fallback
  const translated = translate(`privacy.confirmation.phrases.${action}`, fallback).trim()
  return translated.length > 0 ? translated : fallback
}

export function matchesConfirmationPhrase(expected: string, actual: string): boolean {
  const left = expected.trim()
  const right = actual.trim()
  if (!left || left.length !== right.length) return false
  return crypto.timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}
