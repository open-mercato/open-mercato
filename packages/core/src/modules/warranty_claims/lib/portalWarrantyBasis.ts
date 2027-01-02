import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { PortalIntakeInput } from '../data/validators'

const CLAIM_NOTES_MAX_LENGTH = 8000
const NOTES_SEPARATOR = '\n\n'
const NOT_STATED = '-'

export type PortalOrderLineProduct = {
  productName: string | null
  sku: string | null
}

export type PortalOrderLineFacts = PortalOrderLineProduct & {
  productId: string | null
  placedAt: Date | string | null
}

export type PortalWarrantyBasis = {
  purchaseDate: Date | null
  warrantyMonths: number | null
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' ? value : null
}

/** Product name and SKU of an order line: its own values first, then the catalog snapshot taken with the order. */
export function readOrderLineProduct(row: Record<string, unknown>): PortalOrderLineProduct {
  const snapshot = row.catalog_snapshot && typeof row.catalog_snapshot === 'object' && !Array.isArray(row.catalog_snapshot)
    ? row.catalog_snapshot as Record<string, unknown>
    : {}
  return {
    productName: stringField(row, 'name') ?? stringField(snapshot, 'title') ?? stringField(snapshot, 'name'),
    sku: stringField(row, 'sku') ?? stringField(snapshot, 'sku') ?? stringField(snapshot, 'variantSku') ?? stringField(snapshot, 'variant_sku'),
  }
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

type StoredPortalLine = PortalWarrantyBasis & Partial<PortalOrderLineProduct>

function differingText(stated: string | null | undefined, stored: string | null | undefined): string | null {
  const text = stated?.trim()
  return text && text !== stored?.trim() ? text : null
}

/**
 * Keeps what the customer stated about the product and the warranty, where it differs from the stored line, in the staff-only notes.
 * At the length limit the customer's own text is shortened, and a statement is kept only as a whole line.
 */
export function appendUnverifiedWarrantyStatements(
  notes: string | null,
  stated: PortalIntakeInput['lines'],
  stored: StoredPortalLine[],
  translate: TranslateWithFallbackFn,
): string | null {
  const statements = stated.flatMap((line, index) => {
    const purchaseDate = dateOnly(line.purchaseDate)
    const warrantyMonths = line.warrantyMonths ?? null
    const differs = (purchaseDate !== null && purchaseDate !== dateOnly(stored[index]?.purchaseDate))
      || (warrantyMonths !== null && warrantyMonths !== stored[index]?.warrantyMonths)
    const productName = differingText(line.productName, stored[index]?.productName)
    const sku = differingText(line.sku, stored[index]?.sku)
    return [
      ...(productName || sku
        ? [translate(
            'warranty_claims.portal.unverifiedWarranty.product',
            'Line {line}: product {productName}, SKU {sku}',
            { line: index + 1, productName: productName ?? NOT_STATED, sku: sku ?? NOT_STATED },
          )]
        : []),
      ...(differs
        ? [translate(
            'warranty_claims.portal.unverifiedWarranty.line',
            'Line {line}: purchase date {purchaseDate}, warranty months {warrantyMonths}',
            { line: index + 1, purchaseDate: purchaseDate ?? NOT_STATED, warrantyMonths: warrantyMonths ?? NOT_STATED },
          )]
        : []),
    ]
  })
  if (!statements.length) return notes
  const heading = translate('warranty_claims.portal.unverifiedWarranty.heading', 'Stated by the customer, not verified:')
  const allStatements = [heading, ...statements].join('\n')
  const unverified = allStatements.length > CLAIM_NOTES_MAX_LENGTH
    ? allStatements.slice(0, allStatements.lastIndexOf('\n', CLAIM_NOTES_MAX_LENGTH))
    : allStatements
  const customerText = notes?.slice(0, Math.max(0, CLAIM_NOTES_MAX_LENGTH - unverified.length - NOTES_SEPARATOR.length))
  return customerText ? `${customerText}${NOTES_SEPARATOR}${unverified}` : unverified
}
