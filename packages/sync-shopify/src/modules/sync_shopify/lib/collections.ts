export const CATALOG_CATEGORY_ASSIGNMENT_LIMIT = 100

export function plainTextFromHtml(value: string | null, maxLength = 2000): string | null {
  if (!value) return null
  const text = value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  return text.slice(0, maxLength)
}

export function appendCategoryId(existing: readonly string[], categoryId: string): {
  ids: string[]
  added: boolean
  overflow: boolean
} {
  if (existing.includes(categoryId)) {
    return { ids: [...existing], added: false, overflow: false }
  }
  if (existing.length >= CATALOG_CATEGORY_ASSIGNMENT_LIMIT) {
    return { ids: [...existing], added: false, overflow: true }
  }
  return { ids: [...existing, categoryId], added: true, overflow: false }
}
