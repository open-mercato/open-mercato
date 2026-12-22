import {
  PdfRenderOutputTooLargeError,
  PdfRenderTimeoutError,
  type PdfRendererService,
} from '@open-mercato/shared/lib/pdf/renderer'
import { renderReportPdf, ReportPdfError } from '../lib/pdf/render'
import { pdfLabels } from '../lib/pdf/report-pdf'
import { exportErrorCode } from '../lib/export-job'

const translate = (_key: string, fallback?: string) => fallback ?? _key

const fallback = {
  title: 'Report',
  meta: [],
  criteria: [],
  blocks: [],
  pageSize: 'A4' as const,
  landscape: false,
  labels: pdfLabels(translate),
}

function failingRenderer(error: Error): PdfRendererService & { renderHtml: jest.Mock } {
  return { isAvailable: () => true, renderHtml: jest.fn(async () => { throw error }) }
}

describe('report PDF render errors', () => {
  it('maps a renderer timeout to pdf_timeout and does not fall back to the table-only PDF', async () => {
    const renderer = failingRenderer(new PdfRenderTimeoutError())
    const outcome = renderReportPdf({ html: '<p/>', fallback, renderer, timeoutMs: 5 })
    await expect(outcome).rejects.toBeInstanceOf(ReportPdfError)
    await expect(outcome).rejects.toMatchObject({ code: 'pdf_timeout' })
    expect(renderer.renderHtml).toHaveBeenCalledWith({ html: '<p/>', timeoutMs: 5 })
  })

  it('maps an output-size failure to pdf_too_large', async () => {
    const outcome = renderReportPdf({ html: '<p/>', fallback, renderer: failingRenderer(new PdfRenderOutputTooLargeError()), timeoutMs: 1000 })
    await expect(outcome).rejects.toMatchObject({ code: 'pdf_too_large' })
  })

  it('reports both codes on the execution unchanged', () => {
    expect(exportErrorCode(new ReportPdfError('pdf_timeout'))).toBe('pdf_timeout')
    expect(exportErrorCode(new ReportPdfError('pdf_too_large'))).toBe('pdf_too_large')
  })
})
