import type { StorefrontProductExtras, StorefrontReview, StorefrontSafetyContact } from './types'

export const MAX_HIGHLIGHTS = 2
const MAX_RATING = 5

export type StarFill = 'full' | 'half' | 'empty'

/** A rating worth showing: at least one review and an average inside the scale. */
export function readRating(product: StorefrontProductExtras): { average: number; count: number } | null {
  const rating = product.rating
  if (!rating || !Number.isFinite(rating.average) || !Number.isFinite(rating.count)) return null
  if (rating.count < 1 || rating.average <= 0 || rating.average > MAX_RATING) return null
  return { average: rating.average, count: Math.floor(rating.count) }
}

/** Five stars for a score, rounded to the nearest half. */
export function starFills(score: number): StarFill[] {
  const halves = Math.round(Math.min(Math.max(score, 0), MAX_RATING) * 2)
  return Array.from({ length: MAX_RATING }, (_, index) => (halves >= (index + 1) * 2 ? 'full' : halves === index * 2 + 1 ? 'half' : 'empty'))
}

export function readReviews(product: StorefrontProductExtras): StorefrontReview[] {
  return (product.reviews ?? []).filter((review) => review.body.trim() && review.rating > 0 && review.rating <= MAX_RATING)
}

export function readHighlights(product: StorefrontProductExtras): string[] {
  const labels = (product.highlights ?? []).map((label) => label.trim()).filter(Boolean)
  return Array.from(new Set(labels)).slice(0, MAX_HIGHLIGHTS)
}

export function readAttributes(product: StorefrontProductExtras): Array<{ label: string; value: string }> {
  return (product.attributes ?? []).flatMap((entry) => (entry.label.trim() && entry.value.trim() ? [{ label: entry.label.trim(), value: entry.value.trim() }] : []))
}

export type SafetyInfo = { manufacturer: StorefrontSafetyContact | null; responsiblePerson: StorefrontSafetyContact | null; warnings: string | null }

function readContact(contact: StorefrontSafetyContact | null | undefined): StorefrontSafetyContact | null {
  return contact && contact.name.trim() ? contact : null
}

/** Who made the product and who answers for it in the EU; null when the shop was given none of it. */
export function readSafety(product: StorefrontProductExtras): SafetyInfo | null {
  const manufacturer = readContact(product.safety?.manufacturer)
  const responsiblePerson = readContact(product.safety?.responsiblePerson)
  const warnings = product.safety?.warnings?.trim() || null
  return manufacturer || responsiblePerson || warnings ? { manufacturer, responsiblePerson, warnings } : null
}
