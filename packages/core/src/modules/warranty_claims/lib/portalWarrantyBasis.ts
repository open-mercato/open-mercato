import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { PortalIntakeInput } from '../data/validators'

const CLAIM_NOTES_MAX_LENGTH = 8000
const NOT_STATED = '-'

export type PortalOrderLineFacts = {
  productId: string | null
  placedAt: Date | string | null
}

export type PortalWarrantyBasis = {
  purchaseDate: Date | null
  warrantyMonths: number | null
}

/**
 * Warranty basis of a portal claim line, taken only from the customer's own order
 * and the organization's settings. Without an order line it stays unknown, so staff decide.
 */
export function resolvePortalWarrantyBasis(
  orderLine: PortalOrderLineFacts | undefined,
  defaultWarrantyMonths: number | null,
): PortalWarrantyBasis {
  const placedAt = orderLine?.placedAt ? new Date(orderLine.placedAt) : null
  if (!placedAt || Number.isNaN(placedAt.getTime())) return { purchaseDate: null, warrantyMonths: null }
  return { purchaseDate: placedAt, warrantyMonths: defaultWarrantyMonths }
}

function dateOnly(value: Date | null | undefined): string | null {
  return value ? value.toISOString().slice(0, 10) : null
}

/** Keeps what the customer stated about the warranty, where it differs from the stored basis, in the staff-only notes. */
export function appendUnverifiedWarrantyStatements(
  notes: string | null,
  stated: PortalIntakeInput['lines'],
  stored: PortalWarrantyBasis[],
  translate: TranslateWithFallbackFn,
): string | null {
  const statements = stated.flatMap((line, index) => {
    const purchaseDate = dateOnly(line.purchaseDate)
    const warrantyMonths = line.warrantyMonths ?? null
    const differs = (purchaseDate !== null && purchaseDate !== dateOnly(stored[index]?.purchaseDate))
      || (warrantyMonths !== null && warrantyMonths !== stored[index]?.warrantyMonths)
    if (!differs) return []
    return [translate(
      'warranty_claims.portal.unverifiedWarranty.line',
      'Line {line}: purchase date {purchaseDate}, warranty months {warrantyMonths}',
      { line: index + 1, purchaseDate: purchaseDate ?? NOT_STATED, warrantyMonths: warrantyMonths ?? NOT_STATED },
    )]
  })
  if (!statements.length) return notes
  const heading = translate('warranty_claims.portal.unverifiedWarranty.heading', 'Stated by the customer, not verified:')
  return [...(notes ? [notes, ''] : []), heading, ...statements].join('\n').slice(0, CLAIM_NOTES_MAX_LENGTH)
}
