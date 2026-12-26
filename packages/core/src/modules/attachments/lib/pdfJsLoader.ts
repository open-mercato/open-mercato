import path from 'path'
import { createRequire } from 'module'
import {
  checkPdfExpansionBudget,
  PdfExpansionBudgetExceededError,
  resolveDefaultPdfMaxExpandedBytes,
  type PdfExpansionBudgetOptions,
} from './pdfExpansionBudget'

const moduleRequire = createRequire(path.join(process.cwd(), 'package.json'))
const pdfJsPackageRoot = path.dirname(moduleRequire.resolve('pdfjs-dist/package.json'))

export const PDF_CMAP_URL = `${path.join(pdfJsPackageRoot, 'cmaps')}${path.sep}`
export const PDF_STANDARD_FONT_DATA_URL = `${path.join(pdfJsPackageRoot, 'standard_fonts')}${path.sep}`

export type OpenPdfDocumentOptions = {
  maxExpandedBytes?: number
  expansionBudget?: PdfExpansionBudgetOptions
}

export async function openPdfDocument(data: Uint8Array, options: OpenPdfDocumentOptions = {}) {
  const maxExpandedBytes = options.maxExpandedBytes ?? resolveDefaultPdfMaxExpandedBytes()
  const budget = await checkPdfExpansionBudget(data, maxExpandedBytes, options.expansionBudget)
  if (!budget.ok) {
    throw new PdfExpansionBudgetExceededError(budget.reason, maxExpandedBytes, budget.expandedBytes)
  }
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  return getDocument({
    data,
    cMapUrl: PDF_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDF_STANDARD_FONT_DATA_URL,
  })
}
