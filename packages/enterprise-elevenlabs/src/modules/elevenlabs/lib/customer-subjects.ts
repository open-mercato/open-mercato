const PERSON_SUBJECT_TYPES = new Set(['customers:person', 'customers.person', 'customers:customer_person_profile'])
const COMPANY_SUBJECT_TYPES = new Set(['customers:company', 'customers.company', 'customers:customer_company_profile'])

export type CustomerSubjectKind = 'person' | 'company'

/** Kind of `customers` record a conversation subject points at, or null for any other subject. */
export function customerSubjectKind(entityType: string | null | undefined): CustomerSubjectKind | null {
  if (!entityType) return null
  if (PERSON_SUBJECT_TYPES.has(entityType)) return 'person'
  if (COMPANY_SUBJECT_TYPES.has(entityType)) return 'company'
  return null
}
