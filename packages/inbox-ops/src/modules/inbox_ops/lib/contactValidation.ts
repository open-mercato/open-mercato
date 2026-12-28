import type { InboxActionType } from '../data/entities'

/**
 * Lowercase the contact-type fields of an action payload ("Person" / "Company" → "person" / "company").
 * Shared by execution and permission checks so they read the same contact type.
 */
export function normalizeContactTypeFields(payload: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...payload }
  if (typeof normalized.type === 'string') {
    normalized.type = normalized.type.toLowerCase()
  }
  if (typeof normalized.contactType === 'string') {
    normalized.contactType = normalized.contactType.toLowerCase()
  }
  return normalized
}

const CONTACT_TYPE_FIELD_BY_ACTION: Partial<Record<InboxActionType, 'type' | 'contactType'>> = {
  create_contact: 'type',
  link_contact: 'contactType',
  log_activity: 'contactType',
}

/**
 * Lowercase the contact-type field of a built-in contact action's payload, whose schema accepts
 * only "person" / "company". Payloads of every other action type are returned unchanged.
 */
export function normalizeContactActionPayload(
  actionType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const field = CONTACT_TYPE_FIELD_BY_ACTION[actionType as InboxActionType]
  const value = field ? payload[field] : undefined
  if (!field || typeof value !== 'string') return payload
  return { ...payload, [field]: value.toLowerCase() }
}

/**
 * Check if a contact action has a name issue that prevents acceptance.
 * - create_contact (person): requires first+last name (2+ space-separated parts)
 * - link_contact: requires a non-empty contactName
 */
export function hasContactNameIssue(action: {
  actionType: InboxActionType | string
  payload: Record<string, unknown>
}): boolean {
  if (action.actionType === 'link_contact') {
    const contactName = typeof action.payload.contactName === 'string' ? action.payload.contactName : ''
    return contactName.trim().length === 0
  }
  if (action.actionType !== 'create_contact') return false
  const type = (action.payload.type as string) || 'person'
  if (type !== 'person') return false
  const name = typeof action.payload.name === 'string' ? action.payload.name : ''
  const { cleanedName } = stripTitleFromName(name)
  return cleanedName.trim().split(/\s+/).length < 2
}

/**
 * Common titles/salutations that should be stripped from names before splitting.
 * Covers English, Polish, German, Spanish, and French academic/professional titles.
 */
const TITLE_TOKENS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'sir', 'lady', 'lord',
  'mgr', 'inż', 'lic', 'hab',
  'herr', 'frau',
  'sr', 'sra', 'srta',
  'ing', 'dott', 'arch',
])

/**
 * Strip leading title/salutation tokens (e.g. "mgr", "Dr.", "Prof.") from a name.
 * Returns the cleaned name and any stripped title.
 */
export function stripTitleFromName(name: string): { cleanedName: string; title: string | null } {
  const parts = name.trim().split(/\s+/).filter((p) => p.length > 0)
  if (parts.length < 2) return { cleanedName: name.trim(), title: null }
  const firstToken = parts[0].replace(/\.$/, '').toLowerCase()
  if (TITLE_TOKENS.has(firstToken)) {
    return { cleanedName: parts.slice(1).join(' '), title: parts[0] }
  }
  return { cleanedName: name.trim(), title: null }
}

/**
 * Split a full name into first and last name parts.
 * Strips leading titles (mgr, Dr, Prof, etc.) before splitting.
 * Falls back to deriving name parts from email when name is a single word.
 */
export function splitPersonName(name: string, email?: string): { firstName: string; lastName: string } {
  const { cleanedName } = stripTitleFromName(name)
  const trimmed = cleanedName.trim()
  const parts = trimmed.split(/\s+/).filter((item) => item.length > 0)

  if (parts.length >= 2) {
    return {
      firstName: parts[0],
      lastName: parts.slice(1).join(' '),
    }
  }

  // Fallback: try to derive first/last from email address
  if (email) {
    const localPart = email.split('@')[0] || ''
    const emailParts = localPart.split(/[._-]/).filter((p) => p.length > 0)
    if (emailParts.length >= 2) {
      return {
        firstName: emailParts[0].charAt(0).toUpperCase() + emailParts[0].slice(1).toLowerCase(),
        lastName: emailParts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(' '),
      }
    }
  }

  return {
    firstName: parts[0] || trimmed,
    lastName: '',
  }
}
