import { createFallbackTranslator, type TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { hasContactNameIssue, normalizeContactTypeFields } from './contactValidation'

type Action = { id: string; actionType: string; payload: Record<string, unknown> }
type Discrepancy = { actionId?: string | null; severity: string; resolved?: boolean }

const englishFallback = createFallbackTranslator({})

export function getActionBlockReason(
  action: Action,
  discrepancies: readonly Discrepancy[],
  translate: TranslateWithFallbackFn = englishFallback,
): string | null {
  const payload = normalizeContactTypeFields(action.payload)
  if (action.actionType === 'link_contact' && !payload.contactName) {
    payload.contactName = payload.name ?? payload.displayName ?? payload.matchedContactName
  }
  if (hasContactNameIssue({ ...action, payload })) {
    return translate('inbox_ops.errors.contactNameRequired', 'Complete the contact name before accepting')
  }
  if (discrepancies.some((item) => item.actionId === action.id && !item.resolved && item.severity === 'error')) {
    return translate('inbox_ops.action.accept_blocked', 'Resolve errors before accepting')
  }
  return null
}
