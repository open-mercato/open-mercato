import puppeteer from 'puppeteer-core'
import {
  createPdfRenderer,
  createPdfRendererService,
  type PdfBrowser,
  type PdfRendererService,
} from '@open-mercato/shared/lib/pdf/renderer'

export {
  PDF_RENDER_MAX_CONCURRENCY,
  PDF_RENDER_MAX_QUEUE,
  PDF_RENDER_ACQUIRE_TIMEOUT_MS,
  PDF_RENDER_TIMEOUT_MS,
  PDF_PAGE_CLOSE_TIMEOUT_MS,
  PDF_MAX_OUTPUT_BYTES,
  PdfRenderOverloadedError,
  PdfRenderTimeoutError,
  PdfRenderOutputTooLargeError,
  isPdfRenderOverloadedError,
  isPdfRenderTimeoutError,
  isPdfRenderOutputTooLargeError,
  createPdfRenderer,
  resolveChromiumExecutablePath,
} from '@open-mercato/shared/lib/pdf/renderer'
export type {
  PdfAssetRequest,
  PdfPage,
  PdfBrowser,
  PdfBrowserLauncher,
} from '@open-mercato/shared/lib/pdf/renderer'

/** Longest per-render timeout a consumer may request (reports use `OM_REPORTS_PDF_TIMEOUT_MS`, default 60 s). */
const PDF_MAX_RENDER_TIMEOUT_MS = 120_000

const PDF_RENDERER_KEY = Symbol.for('open-mercato.documents.pdfRenderer')
const globalStore = globalThis as typeof globalThis & {
  [PDF_RENDERER_KEY]?: ReturnType<typeof createPdfRenderer>
}
const processPdfRenderer = globalStore[PDF_RENDERER_KEY]
  ?? (globalStore[PDF_RENDERER_KEY] = createPdfRenderer(
    (options) => puppeteer.launch(options) as unknown as Promise<PdfBrowser>,
    { maxRenderTimeoutMs: PDF_MAX_RENDER_TIMEOUT_MS },
  ))

export const renderPdfWithChromium = processPdfRenderer.render

/** The process renderer exposed as the shared `pdfRenderer` DI service (decision D5). */
export const pdfRendererService: PdfRendererService = createPdfRendererService(processPdfRenderer)
