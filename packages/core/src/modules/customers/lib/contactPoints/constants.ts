export const CONTACT_POINT_KINDS = ['email', 'phone'] as const
export type ContactPointKind = typeof CONTACT_POINT_KINDS[number]
export type ContactPointReconciliationState = 'reconciled' | 'required'

export const CONTACT_POINT_EMAIL_MAX_LENGTH = 320
export const CONTACT_POINT_PHONE_MAX_LENGTH = 50
export const CONTACT_POINT_VALUE_INPUT_MAX_LENGTH = 1024
export const CONTACT_POINT_TYPE_MAX_LENGTH = 150
export const CONTACT_POINT_DELIVERY_SOURCE_MAX_LENGTH = 200
export const CONTACT_POINT_MAX_NON_PRIMARY_PER_KIND = 50
export const CONTACT_POINT_MAX_TOMBSTONES_PER_KIND = 50

export const PERSON_CONTACT_TYPE_DICTIONARY_KIND = 'contact_points.person_type'
export const COMPANY_CONTACT_TYPE_DICTIONARY_KIND = 'contact_points.company_type'
export const PERSON_CONTACT_TYPES_ROUTE_KIND = 'person_contact_types'
export const COMPANY_CONTACT_TYPES_ROUTE_KIND = 'company_contact_types'

export const CONTACT_POINT_RESERVED_DICTIONARY_KINDS = [
  PERSON_CONTACT_TYPE_DICTIONARY_KIND,
  COMPANY_CONTACT_TYPE_DICTIONARY_KIND,
] as const
export const PERSON_CONTACT_TYPE_DEFAULTS = ['work', 'mobile', 'private'] as const
export const COMPANY_CONTACT_TYPE_DEFAULTS = ['general', 'billing', 'switchboard'] as const

export function isReservedContactPointDictionaryKind(kind: string): boolean {
  return CONTACT_POINT_RESERVED_DICTIONARY_KINDS.some((reservedKind) => reservedKind === kind)
}

export function contactTypeDictionaryKindForParent(parentKind: 'person' | 'company') {
  return parentKind === 'person' ? PERSON_CONTACT_TYPE_DICTIONARY_KIND : COMPANY_CONTACT_TYPE_DICTIONARY_KIND
}

export function contactTypeDefaultsForParent(parentKind: 'person' | 'company') {
  return parentKind === 'person' ? PERSON_CONTACT_TYPE_DEFAULTS : COMPANY_CONTACT_TYPE_DEFAULTS
}

export function contactTypeDefaultLabelKey(token: string): string {
  return `customers.contactPoints.defaultTypes.${token}`
}

export const CONTACT_POINT_LIMIT_CODE = 'CONTACT_POINT_LIMIT'
export const CONTACT_POINT_DUPLICATE_CODE = 'CONTACT_POINT_DUPLICATE'
export const CONTACT_POINT_RECONCILIATION_REQUIRED_CODE = 'CONTACT_POINT_RECONCILIATION_REQUIRED'
export const CONTACT_POINT_TARGET_MISMATCH_CODE = 'CONTACT_POINT_TARGET_MISMATCH'
export const CONTACT_POINT_UNREADABLE_CODE = 'CONTACT_POINT_UNREADABLE'
export const CONTACT_POINT_PRIMARY_INVARIANT_CODE = 'CONTACT_POINT_PRIMARY_INVARIANT'

export const CONTACT_POINT_RESOURCE_KIND = 'customers.contact_point'
export const CONTACT_POINT_RECONCILE_RESOURCE_KIND = 'customers.contact_point_reconcile'
export const CONTACT_POINTS_EXTENSION_TABLE_ID = 'customers.contact_points'
