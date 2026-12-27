import { hasContactNameIssue, normalizeContactTypeFields } from './contactValidation'

type Action = { id: string; actionType: string; payload: Record<string, unknown> }
type Discrepancy = { actionId?: string | null; severity: string; resolved?: boolean }

export function getActionBlockReason(action: Action, discrepancies: readonly Discrepancy[]): string | null {
  const payload = normalizeContactTypeFields(action.payload)
  if (action.actionType === 'link_contact' && !payload.contactName) {
    payload.contactName = payload.name ?? payload.displayName ?? payload.matchedContactName
  }
  if (hasContactNameIssue({ ...action, payload })) {
    return 'Complete the contact name before accepting'
  }
  if (discrepancies.some((item) => item.actionId === action.id && !item.resolved && item.severity === 'error')) {
    return 'Resolve errors before accepting'
  }
  return null
}
