import fs from 'fs/promises'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveMaxOcrPages, resolvePdfPageIterationLimit } from './ocrLimits'
import { resolveTextExtractionMaxBytes, resolveTextExtractionMaxChars } from './textExtraction'
import { openPdfDocument } from './pdfJsLoader'
import {
  PdfExpansionBudgetExceededError,
  type PdfExpansionBudgetOptions,
} from './pdfExpansionBudget'

const logger = createLogger('attachments').child({ component: 'pdf-processing' })

const MIN_RENDER_SCALE = 2
const MAX_RENDER_SCALE = 4
const MAX_RENDER_DIMENSION = 2200
const MAX_RENDER_PIXELS = 8_000_000
const MAX_RENDER_SIDE = 16_384

type PdfTextContentChunk = { items?: Array<{ str?: string }> }

type PdfPageProxyLike = {
  cleanup: () => void
  streamTextContent: () => {
    getReader: () => {
      read: () => Promise<{ done: boolean; value?: PdfTextContentChunk }>
    }
  }
  getViewport: (args: { scale: number }) => { width: number; height: number }
  render: (args: { canvasContext: unknown; viewport: { width: number; height: number } }) => { promise: Promise<void> }
}

type PdfCanvasFactoryLike = {
  create: (width: number, height: number) => {
    canvas: { toBuffer: (mimeType: string) => Buffer | Uint8Array }
    context: unknown
  }
  destroy: (canvasAndContext: {
    canvas: { toBuffer: (mimeType: string) => Buffer | Uint8Array } | null
    context: unknown
  }) => void
}

type PdfDocumentProxyLike = {
  numPages: number
  canvasFactory: PdfCanvasFactoryLike
  getPage: (pageNumber: number) => Promise<PdfPageProxyLike>
}

export type PdfPageOcrInput = {
  pageNumber: number
  extractedText: string | null
  imageBuffer: Buffer | null
}

export type PdfOcrPreparationResult = {
  pageCount: number
  pages: PdfPageOcrInput[]
}

export type PreparePdfPagesForOcrOptions = {
  pageNumbers?: readonly number[]
  alwaysRender?: boolean
  maxBytes?: number
  expansionBudget?: PdfExpansionBudgetOptions
}

function resolveSelectedPageNumbers(
  numPages: number,
  maxPages: number,
  pageNumbers: readonly number[] | undefined,
): number[] {
  if (pageNumbers === undefined) {
    const pageLimit = resolvePdfPageIterationLimit(numPages, maxPages)
    return Array.from({ length: pageLimit }, (_value, index) => index + 1)
  }
  const selected = [...new Set(pageNumbers)]
    .filter((pageNumber) => Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= numPages)
    .sort((left, right) => left - right)
  return selected.slice(0, Math.max(0, Math.floor(maxPages)))
}

function normalizePdfText(rawText: string): string | null {
  const normalized = rawText.replace(/\s+/g, ' ').trim()
  return normalized.length > 0 ? normalized : null
}

async function readPdfPageTextWithinBudget(
  page: PdfPageProxyLike,
  maxChars: number,
): Promise<{ text: string | null; budgetExhausted: boolean }> {
  const reader = page.streamTextContent().getReader()
  let collected = ''
  let budgetExhausted = false
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (budgetExhausted) continue
    const items = Array.isArray(value?.items) ? value.items : []
    for (const item of items) {
      const str = typeof item?.str === 'string' ? item.str : ''
      if (str.length === 0) continue
      collected = collected.length > 0 ? `${collected} ${str}` : str
      if (collected.length >= maxChars) {
        collected = collected.slice(0, maxChars)
        budgetExhausted = true
        break
      }
    }
  }
  return { text: normalizePdfText(collected), budgetExhausted }
}

function resolvePdfRenderScale(page: PdfPageProxyLike): number {
  const baseViewport = page.getViewport({ scale: 1 })
  const baseLargestDimension = Math.max(baseViewport.width, baseViewport.height)
  let scale = Math.min(
    MAX_RENDER_SCALE,
    Math.max(MIN_RENDER_SCALE, MAX_RENDER_DIMENSION / Math.max(baseLargestDimension, 1)),
  )

  const viewport = page.getViewport({ scale })
  const pixelCount = viewport.width * viewport.height
  if (pixelCount > MAX_RENDER_PIXELS) {
    scale *= Math.sqrt(MAX_RENDER_PIXELS / pixelCount)
  }

  return Math.min(scale, MAX_RENDER_SIDE / Math.max(baseLargestDimension, 1))
}

async function renderPdfPageToImageBuffer(
  page: PdfPageProxyLike,
  canvasFactory: PdfCanvasFactoryLike,
): Promise<Buffer> {
  const viewport = page.getViewport({ scale: resolvePdfRenderScale(page) })
  const canvasAndContext = canvasFactory.create(viewport.width, viewport.height)

  try {
    const renderTask = page.render({
      canvasContext: canvasAndContext.context,
      viewport,
    })
    await renderTask.promise
    const imageBuffer = canvasAndContext.canvas.toBuffer('image/png')
    return Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer)
  } finally {
    canvasFactory.destroy(canvasAndContext)
  }
}

export async function preparePdfPagesForOcr(
  filePath: string,
  options: PreparePdfPagesForOcrOptions = {},
): Promise<PdfOcrPreparationResult> {
  const maxBytes = options.maxBytes ?? resolveTextExtractionMaxBytes()
  if (typeof fs.stat === 'function') {
    const stats = await fs.stat(filePath)
    if (stats.size > maxBytes) {
      logger.warn('PDF OCR preparation skipped: file exceeds size budget', { filePath, size: stats.size, maxBytes })
      throw new PdfExpansionBudgetExceededError('input_too_large', maxBytes, stats.size)
    }
  }
  const data = new Uint8Array(await fs.readFile(filePath))
  let loadingTask: Awaited<ReturnType<typeof openPdfDocument>>
  try {
    loadingTask = await openPdfDocument(data, {
      maxExpandedBytes: maxBytes,
      expansionBudget: options.expansionBudget,
    })
  } catch (error) {
    if (error instanceof PdfExpansionBudgetExceededError) {
      logger.warn('PDF OCR preparation skipped: expanded size or compression ratio exceeds budget', {
        filePath,
        maxBytes: error.maxBytes,
        reason: error.reason,
        expandedBytes: error.expandedBytes,
      })
    }
    throw error
  }

  const pdfDocument = (await loadingTask.promise) as unknown as PdfDocumentProxyLike

  try {
    const pages: PdfPageOcrInput[] = []
    const maxPages = resolveMaxOcrPages()
    const selectedPageNumbers = resolveSelectedPageNumbers(pdfDocument.numPages, maxPages, options.pageNumbers)
    if (options.pageNumbers === undefined && pdfDocument.numPages > selectedPageNumbers.length) {
      logger.warn('PDF page count exceeds OCR cap; truncating', {
        numPages: pdfDocument.numPages,
        maxPages: selectedPageNumbers.length,
        filePath,
      })
    }

    let remainingTextChars = resolveTextExtractionMaxChars()
    for (const pageNumber of selectedPageNumbers) {
      if (!options.alwaysRender && remainingTextChars <= 0) {
        logger.warn('PDF text layer exceeds OCR character budget; truncating', { pageNumber, filePath })
        break
      }
      const page = await pdfDocument.getPage(pageNumber)

      try {
        if (!options.alwaysRender) {
          const { text: extractedText, budgetExhausted } = await readPdfPageTextWithinBudget(page, remainingTextChars)
          if (budgetExhausted) remainingTextChars = 0
          else remainingTextChars -= extractedText?.length ?? 0
          if (extractedText) {
            pages.push({
              pageNumber,
              extractedText,
              imageBuffer: null,
            })
            continue
          }
        }

        pages.push({
          pageNumber,
          extractedText: null,
          imageBuffer: await renderPdfPageToImageBuffer(page, pdfDocument.canvasFactory),
        })
      } finally {
        page.cleanup()
      }
    }

    return {
      pageCount: pages.length,
      pages,
    }
  } finally {
    await loadingTask.destroy()
  }
}
