import {
  extractOptimisticLockConflict,
  extractRecordLockConflict,
} from '@open-mercato/ui/backend/utils/optimisticLock'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'

type TranslateFn = (key: string, fallback?: string, params?: Record<string, string | number>) => string

const GENERIC_HTTP_MESSAGE_PATTERN = /^Request failed \(\d+\)$/
const RAW_CONFLICT_ERROR_TOKENS = new Set(['record_modified', 'record_lock_conflict'])

export function getRoleMutationErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' && Number.isFinite(status) ? status : null
}

export function isStaleRoleMutationError(error: unknown): boolean {
  const status = getRoleMutationErrorStatus(error)
  return status === 404 || status === 409
}

function extractServerReason(error: unknown, t: TranslateFn): string | null {
  const normalized = normalizeCrudServerError(error)
  const rawMessage = typeof normalized.message === 'string' ? normalized.message.trim() : ''
  const firstFieldError = normalized.fieldErrors
    ? Object.values(normalized.fieldErrors).find((value) => typeof value === 'string' && value.trim().length > 0)?.trim() ?? null
    : null
  const localizedValidationFailed = t('customers.errors.validationFailed', 'Validation failed').trim().toLowerCase()
  const isGenericValidationMessage =
    !rawMessage ||
    rawMessage.toLowerCase() === 'validation failed' ||
    rawMessage.toLowerCase() === localizedValidationFailed

  const candidate = isGenericValidationMessage && firstFieldError
    ? firstFieldError
    : rawMessage || firstFieldError

  if (!candidate) return null
  if (candidate.startsWith('[internal]')) return null
  if (GENERIC_HTTP_MESSAGE_PATTERN.test(candidate)) return null
  return candidate
}

function ensureSentenceEnding(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`
}

export function resolveRoleMutationErrorMessage(
  error: unknown,
  fallback: string,
  t: TranslateFn,
): string {
  const status = getRoleMutationErrorStatus(error)
  if (status === null || status < 400 || status >= 500) {
    return fallback
  }

  if (extractOptimisticLockConflict(error) || extractRecordLockConflict(error)) {
    return t(
      'ui.forms.flash.recordModified',
      'This record was modified by someone else. Refresh and try again.',
    )
  }

  const serverReason = extractServerReason(error, t)
  if (status === 409 && serverReason && RAW_CONFLICT_ERROR_TOKENS.has(serverReason)) {
    return t(
      'ui.forms.flash.recordModified',
      'This record was modified by someone else. Refresh and try again.',
    )
  }
  if (status === 404 || status === 409) {
    return t('customers.roles.staleRefreshHint', '{{reason}} Showing the latest assignments.', {
      reason: ensureSentenceEnding(serverReason ?? fallback),
    })
  }

  return serverReason ?? fallback
}
