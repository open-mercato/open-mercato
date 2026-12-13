import { COMPANY_RELATIONSHIP_TYPE_KIND, COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND } from './companyRelationshipTypeConstants'
import { DEAL_TYPE_KIND, DEAL_TYPE_ROUTE_KIND } from './dealTypeConstants'

export const RESERVED_TAG_CATEGORY_KINDS: ReadonlySet<string> = new Set([
  DEAL_TYPE_KIND,
  DEAL_TYPE_ROUTE_KIND,
  COMPANY_RELATIONSHIP_TYPE_KIND,
  COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND,
])

export function isReservedTagCategoryKind(kind: string): boolean {
  return RESERVED_TAG_CATEGORY_KINDS.has(kind.trim().toLowerCase())
}
