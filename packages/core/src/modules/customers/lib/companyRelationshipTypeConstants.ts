export const COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND = 'company-relationship-types'
export const COMPANY_RELATIONSHIP_TYPE_KIND = 'company_relationship_type'
export const COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD = 'relationship_type'

export const COMPANY_RELATIONSHIP_TYPE_MAX_RAW = 64
export const COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT = 32
export const COMPANY_RELATIONSHIP_TYPE_MAX_LENGTH = 150

export const RESERVED_TAG_CATEGORY_KINDS: ReadonlySet<string> = new Set([
  COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND,
  COMPANY_RELATIONSHIP_TYPE_KIND,
])

export type CompanyRelationshipTypeDefault = {
  value: string
  label: string
  color: string
  icon: string
}

export const COMPANY_RELATIONSHIP_TYPE_DEFAULTS: readonly CompanyRelationshipTypeDefault[] = [
  { value: 'customer_account', label: 'Customer account', color: '#2563eb', icon: 'lucide:building-2' },
  { value: 'partner', label: 'Partner', color: '#7c3aed', icon: 'lucide:handshake' },
  { value: 'reseller', label: 'Reseller', color: '#0891b2', icon: 'lucide:store' },
  { value: 'supplier', label: 'Supplier', color: '#ca8a04', icon: 'lucide:truck' },
  { value: 'competitor', label: 'Competitor', color: '#dc2626', icon: 'lucide:swords' },
  { value: 'investor', label: 'Investor', color: '#16a34a', icon: 'lucide:landmark' },
]

export function normalizeCompanyRelationshipToken(value: string): string {
  return value.trim().toLowerCase()
}

export function compareCompanyRelationshipTokens(left: string, right: string): number {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const difference = left.codePointAt(index)! - right.codePointAt(index)!
    if (difference) return difference
  }
  return left.length - right.length
}

export function isReservedTagCategoryKind(kind: string): boolean {
  return RESERVED_TAG_CATEGORY_KINDS.has(kind.trim().toLowerCase())
}
