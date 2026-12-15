export const WARRANTY_CLAIM_ENTITY_ID = 'warranty_claims:warranty_claim'

function readTrimmed(record: Record<string, unknown>, snakeKey: string, camelKey: string): string | null {
  const value = record[snakeKey] ?? record[camelKey]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

export function buildWarrantyClaimHref(claimId: string | null | undefined): string | null {
  if (typeof claimId !== 'string') return null
  const trimmed = claimId.trim()
  return trimmed ? `/backend/warranty_claims/${trimmed}` : null
}

export function buildWarrantyClaimCitationLabel(record: Record<string, unknown>): string | null {
  return readTrimmed(record, 'claim_number', 'claimNumber')
}
