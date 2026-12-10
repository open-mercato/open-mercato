export const RESERVED_TAG_CATEGORY_KINDS: ReadonlySet<string> = new Set(['deal_types', 'deal_type'])

export function isReservedTagCategoryKind(kind: string): boolean {
  return RESERVED_TAG_CATEGORY_KINDS.has(kind.trim().toLowerCase())
}
