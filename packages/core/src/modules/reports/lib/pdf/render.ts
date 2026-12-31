import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import {
  isPdfRenderOutputTooLargeError,
  isPdfRenderOverloadedError,
  isPdfRenderTimeoutError,
  PDF_RENDERER_DI_KEY,
  type PdfRendererService,
} from '@open-mercato/shared/lib/pdf/renderer'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ConditionalFormatTone } from '@open-mercato/shared/modules/reports/dsl'
import { TONE_FILE_COLORS } from '../conditional-format'
import { interpolate, type PdfBlock, type PdfCriterion, type PdfLabels, type PdfPageSize, type PdfTable } from './html'

function hexColor(hex: string): ReturnType<typeof rgb> {
  const value = Number.parseInt(hex, 16)
  return rgb(((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255)
}

const logger = createLogger('reports').child({ component: 'pdf' })

type Resolver = { resolve: <T = unknown>(name: string) => T }

/** Resolve the shared `pdfRenderer` service softly (registered by the module that owns Chromium). */
export function tryResolvePdfRenderer(container: Resolver): PdfRendererService | null {
  try {
    const service = container.resolve(PDF_RENDERER_DI_KEY) as PdfRendererService | undefined
    return service && typeof service.renderHtml === 'function' ? service : null
  } catch {
    return null
  }
}

/** A PDF failure retrying cannot fix (the queue must not retry). */
export class ReportPdfError extends Error {
  constructor(readonly code: 'pdf_too_large' | 'pdf_timeout' | 'pdf_overloaded') {
    super(code)
    this.name = 'ReportPdfError'
  }
}

export type FallbackPdfContent = {
  title: string
  description?: string | null
  meta: string[]
  criteria: PdfCriterion[]
  blocks: Array<PdfBlock & { title?: string; error?: string | null }>
  pageSize: PdfPageSize
  landscape: boolean
  labels: PdfLabels
}

const PAGE_POINTS: Record<PdfPageSize, [number, number]> = { A4: [595.28, 841.89], Letter: [612, 792] }

/**
 * Standard PDF fonts encode WinAnsi only: strip diacritics and replace
 * anything outside Latin-1 so `pdf-lib` never throws on user data.
 */
export function toWinAnsi(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[–—−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[   ]/g, ' ')
    .replace(/[^\x20-\x7e\xa1-\xff]/g, '?')
}

function fit(text: string, font: PDFFont, size: number, width: number): string {
  let out = toWinAnsi(text)
  if (font.widthOfTextAtSize(out, size) <= width) return out
  while (out.length > 1 && font.widthOfTextAtSize(`${out}...`, size) > width) out = out.slice(0, -1)
  return `${out}...`
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const words = toWinAnsi(text).split(/\s+/)
  const lines: string[] = []
  let line = ''
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word
    if (font.widthOfTextAtSize(candidate, size) > width && line) {
      lines.push(line)
      line = word
    } else {
      line = candidate
    }
  }
  if (line) lines.push(line)
  return lines
}

/**
 * Table-only PDF built with `pdf-lib` — used when the Chromium renderer is
 * not available. Charts are omitted (the header says so); tables, metric
 * cards, criteria and the row-cap footer are kept.
 */
export async function buildFallbackPdf(content: FallbackPdfContent): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.setTitle(toWinAnsi(content.title))
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const [w, h] = PAGE_POINTS[content.pageSize]
  const [pageWidth, pageHeight] = content.landscape ? [h, w] : [w, h]
  const margin = 36
  const usable = pageWidth - margin * 2
  const muted = rgb(0.29, 0.33, 0.39)
  let page: PDFPage = pdf.addPage([pageWidth, pageHeight])
  let y = pageHeight - margin

  const newPage = () => {
    page = pdf.addPage([pageWidth, pageHeight])
    y = pageHeight - margin
  }
  const ensure = (space: number) => {
    if (y - space < margin + 14) newPage()
  }
  const text = (value: string, options: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; x?: number } = {}) => {
    const size = options.size ?? 9
    for (const line of wrap(value, options.font ?? font, size, usable)) {
      ensure(size + 4)
      page.drawText(line, { x: options.x ?? margin, y: y - size, size, font: options.font ?? font, color: options.color })
      y -= size + 4
    }
  }

  text(content.title, { size: 16, font: bold })
  if (content.description) text(content.description, { color: muted })
  for (const line of content.meta) text(line, { color: muted })
  if (content.criteria.length) {
    text(`${content.labels.criteria}: ${content.criteria.map((c) => `${c.label}: ${c.value}`).join('; ')}`)
  }
  text(content.labels.chartsUnavailable, { color: muted })
  y -= 6

  const drawTable = (table: PdfTable) => {
    if (!table.rows.length) {
      text(content.labels.noRows, { color: muted })
      return
    }
    const columnWidth = usable / Math.max(1, table.headers.length)
    const size = table.headers.length > 10 ? 6.5 : 8
    const rowHeight = size + 5
    const numeric = new Set(table.numericColumns)
    const drawRow = (cells: string[], rowFont: PDFFont, tones?: Array<ConditionalFormatTone | null>) => {
      ensure(rowHeight)
      cells.forEach((cell, i) => {
        const tone = tones?.[i]
        if (tone) {
          page.drawRectangle({ x: margin + columnWidth * i, y: y - rowHeight + 2, width: columnWidth, height: rowHeight, color: hexColor(TONE_FILE_COLORS[tone].fill) })
        }
        const value = fit(cell, rowFont, size, columnWidth - 4)
        const x = numeric.has(i)
          ? margin + columnWidth * (i + 1) - 2 - rowFont.widthOfTextAtSize(value, size)
          : margin + columnWidth * i + 2
        page.drawText(value, { x, y: y - size, size, font: rowFont, ...(tone ? { color: hexColor(TONE_FILE_COLORS[tone].text) } : {}) })
      })
      y -= rowHeight
    }
    const drawHeader = () => {
      drawRow(table.headers, bold)
      page.drawLine({ start: { x: margin, y: y + 2 }, end: { x: margin + usable, y: y + 2 }, thickness: 0.5, color: muted })
    }
    drawHeader()
    for (const row of table.rows) {
      if (y - rowHeight < margin + 14) {
        newPage()
        drawHeader()
      }
      drawRow(row.detail ? indentFirstCell(row.cells) : row.cells, row.emphasis ? bold : font, row.tones)
    }
    if (table.total > table.shown) {
      y -= 4
      text(interpolate(content.labels.rowsCapped, { shown: String(table.shown), total: String(table.total) }), { color: muted })
    }
  }

  for (const block of content.blocks) {
    if (block.title) {
      y -= 4
      text(block.title, { size: 11, font: bold })
    }
    if (block.error) {
      text(block.error, { color: muted })
      continue
    }
    for (const metric of block.metrics ?? []) text(`${metric.label}: ${metric.value}`, { size: 11 })
    if (block.table) drawTable(block.table)
    y -= 6
  }

  const pages = pdf.getPages()
  pages.forEach((p, index) => {
    const label = toWinAnsi(`${content.labels.page} ${index + 1} ${content.labels.of} ${pages.length}`)
    p.drawText(label, { x: pageWidth - margin - font.widthOfTextAtSize(label, 8), y: margin / 2, size: 8, font, color: muted })
  })
  return pdf.save()
}

export type RenderedPdf = { body: Buffer; chartsUnavailable: boolean }

/**
 * Print HTML through the shared Chromium renderer; when the renderer is
 * missing or cannot run, build the `pdf-lib` table-only fallback
 * (`chartsUnavailable`). Capacity, timeout and output-size failures are
 * reported as `ReportPdfError` — they are not silently degraded.
 */
export async function renderReportPdf(input: {
  html: string
  fallback: FallbackPdfContent
  renderer: PdfRendererService | null
  timeoutMs: number
}): Promise<RenderedPdf> {
  if (input.renderer && input.renderer.isAvailable()) {
    try {
      const bytes = await input.renderer.renderHtml({ html: input.html, timeoutMs: input.timeoutMs })
      return { body: Buffer.from(bytes), chartsUnavailable: false }
    } catch (err) {
      if (isPdfRenderOverloadedError(err)) throw new ReportPdfError('pdf_overloaded')
      if (isPdfRenderTimeoutError(err)) throw new ReportPdfError('pdf_timeout')
      if (isPdfRenderOutputTooLargeError(err)) throw new ReportPdfError('pdf_too_large')
      logger.warn('Chromium PDF render failed; using the table-only fallback', { err })
    }
  }
  const bytes = await buildFallbackPdf(input.fallback)
  return { body: Buffer.from(bytes), chartsUnavailable: true }
}

/** A Details row prints indented: its first filled cell gets a lead-in. */
function indentFirstCell(cells: string[]): string[] {
  const first = cells.findIndex((cell) => cell.trim().length > 0)
  if (first < 0) return cells
  return cells.map((cell, index) => (index === first ? `    ${cell}` : cell))
}
