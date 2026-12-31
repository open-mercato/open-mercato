'use client'

import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'

function readNonEmptyStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
}

/**
 * Surfaces permission-denied errors for currency and exchange-rate mutations
 * without overwriting the access-denied notice that `apiFetch` already flashed.
 * Returns true when the error was handled.
 */
export function surfaceForbiddenMutationError(error: unknown, t: TranslateFn): boolean {
  if (error instanceof ForbiddenError) {
    const hasAclHints = Boolean(
      (error.requiredFeatures && error.requiredFeatures.length > 0)
      || (error.requiredRoles && error.requiredRoles.length > 0),
    )
    if (!hasAclHints) {
      flash(
        t('ui.auth.accessDenied.generic', 'Access denied: you do not have permission to perform this action.'),
        'error',
      )
    }
    return true
  }

  if (!error || typeof error !== 'object' || (error as { status?: unknown }).status !== 403) {
    return false
  }

  const record = error as { requiredFeatures?: unknown; requiredRoles?: unknown }
  const features = readNonEmptyStringArray(record.requiredFeatures)
  if (features.length > 0) {
    flash(
      t(
        'ui.auth.accessDenied.missingFeatures',
        'Access denied: you are missing the required permission "{features}". Contact your administrator.',
        { features: features.join(', ') },
      ),
      'error',
    )
    return true
  }

  const roles = readNonEmptyStringArray(record.requiredRoles)
  if (roles.length > 0) {
    flash(
      t(
        'ui.auth.accessDenied.requiredRoles',
        'Access denied: this area requires the role "{roles}". Contact your administrator.',
        { roles: roles.join(', ') },
      ),
      'error',
    )
    return true
  }

  flash(
    t('ui.auth.accessDenied.generic', 'Access denied: you do not have permission to perform this action.'),
    'error',
  )
  return true
}
