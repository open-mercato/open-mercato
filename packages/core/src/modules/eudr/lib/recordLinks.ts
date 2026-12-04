export const EUDR_STATEMENT_ENTITY_ID = 'eudr:eudr_due_diligence_statement'
export const EUDR_PLOT_ENTITY_ID = 'eudr:eudr_plot'
export const EUDR_EVIDENCE_SUBMISSION_ENTITY_ID = 'eudr:eudr_evidence_submission'
export const CATALOG_PRODUCT_ENTITY_ID = 'catalog:catalog_product'

const EUDR_STATEMENTS_URL = '/backend/eudr/statements'
const EUDR_PLOTS_URL = '/backend/eudr/plots'
const EUDR_EVIDENCE_SUBMISSIONS_URL = '/backend/eudr/evidence-submissions'
const CATALOG_PRODUCTS_URL = '/backend/catalog/products'

export function normalizeRecordText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

export function readRecordText(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const text = normalizeRecordText(record[key])
    if (text) return text
  }
  return null
}

function buildRecordHref(baseUrl: string, recordId: unknown): string | null {
  const id = normalizeRecordText(recordId)
  return id ? `${baseUrl}/${encodeURIComponent(id)}` : null
}

export function buildEudrStatementHref(statementId: unknown): string | null {
  return buildRecordHref(EUDR_STATEMENTS_URL, statementId)
}

export function buildEudrPlotHref(plotId: unknown): string | null {
  return buildRecordHref(EUDR_PLOTS_URL, plotId)
}

export function buildEudrEvidenceSubmissionHref(submissionId: unknown): string | null {
  return buildRecordHref(EUDR_EVIDENCE_SUBMISSIONS_URL, submissionId)
}

/** Mirrors the catalog module's search URL for products without importing catalog code. */
export function buildCatalogProductHref(productId: unknown): string | null {
  return buildRecordHref(CATALOG_PRODUCTS_URL, productId)
}

export function resolveEvidenceSubmissionSupplierName(record: Record<string, unknown>): string | null {
  const snapshot = record.supplier_snapshot ?? record.supplierSnapshot
  if (!snapshot || typeof snapshot !== 'object') return null
  return readRecordText(snapshot as Record<string, unknown>, 'display_name', 'displayName', 'name')
}

export function buildEudrStatementCitationLabel(record: Record<string, unknown>): string | null {
  return readRecordText(record, 'title')
}

/**
 * `submissionLabel` is the translated "Evidence submission" prefix
 * (`eudr.search.badge.submission`) so search and citations render the same title.
 */
export function buildEudrEvidenceSubmissionCitationLabel(
  record: Record<string, unknown>,
  submissionLabel: string,
): string | null {
  const batchNumber = readRecordText(record, 'batch_number', 'batchNumber')
  if (batchNumber) return `${submissionLabel} ${batchNumber}`
  return resolveEvidenceSubmissionSupplierName(record)
}

export function buildCatalogProductCitationLabel(record: Record<string, unknown>): string | null {
  return readRecordText(record, 'title', 'name') ?? readRecordText(record, 'sku') ?? readRecordText(record, 'handle')
}
