import { execFileSync } from 'node:child_process'
import { promises as fs } from 'fs'
import { join, resolve, sep } from 'path'
import { tmpdir } from 'os'
import { deflateSync } from 'node:zlib'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import JSZip from 'jszip'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { buildWorkbook } from '../../__integration__/helpers/xlsxWorkbook'
import { PdfExpansionBudgetExceededError } from '../pdfExpansionBudget'

// Mock mammoth for DOCX extraction tests.
jest.mock('mammoth', () => ({
  extractRawText: jest.fn().mockResolvedValue({ value: '' }),
}))

// Mock pdfjs-dist for PDF extraction tests.
// The mock must cover both the dynamic import path and the module resolve call
// used at module initialisation to locate CMap/font data.
jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: jest.fn(),
}))

let fixtureDir: string

beforeEach(async () => {
  jest.replaceProperty(process, 'env', { ...process.env })
  fixtureDir = await fs.mkdtemp(join(tmpdir(), 'om-attachment-extraction-'))
})

afterEach(async () => {
  resetTelemetryRuntime()
  jest.restoreAllMocks()
  await fs.rm(fixtureDir, { recursive: true, force: true })
})

function createMockTelemetryRuntime(reportError: TelemetryRuntime['reportError']): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  }
}

async function writeTempFile(name: string, content: string | Buffer): Promise<string> {
  const filePath = join(fixtureDir, name)
  await fs.writeFile(filePath, content)
  return filePath
}

function docxArchive(content = '<document/>'): Promise<Buffer> {
  const zip = new JSZip()
  zip.file('word/document.xml', content)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

function mockPdfPage(...items: Array<{ str: string }>) {
  const reader = {
    read: jest.fn().mockResolvedValue({ done: true }).mockResolvedValueOnce({ done: false, value: { items } }),
    cancel: jest.fn().mockResolvedValue(undefined),
    releaseLock: jest.fn(),
  }
  return {
    reader,
    streamTextContent: jest.fn().mockReturnValue({ getReader: () => reader }),
    cleanup: jest.fn(),
  }
}

async function writeTempWorkbook(name: string, rows: string[][]): Promise<string> {
  const filePath = join(tmpdir(), name)
  await fs.writeFile(filePath, await buildWorkbook([{ name: 'Oferta', rows }]))
  return filePath
}

const extractionSources = ['../textExtraction.ts', '../spreadsheetText.ts', '../pdfExpansionBudget.ts']

// ────────────────────────────────────────────────────────────────────────────
// REGRESSION GUARD — source must not reference child_process or markitdown
// ────────────────────────────────────────────────────────────────────────────
describe('textExtraction — HUNT-PARSER-01 regression guard', () => {
  it.each(extractionSources)('%s does not import child_process', async (sourcePath) => {
    const source = await fs.readFile(resolve(__dirname, sourcePath), 'utf8')
    // Must not have an import or require statement for child_process.
    // (The module may have comments mentioning it — only imports matter.)
    expect(source).not.toMatch(/from ['"]child_process['"]/)
    expect(source).not.toMatch(/require\(['"]child_process['"]\)/)
  })

  it.each(extractionSources)('%s does not reference markitdown binary', async (sourcePath) => {
    const source = await fs.readFile(resolve(__dirname, sourcePath), 'utf8')
    expect(source).not.toContain('markitdown')
  })

  it.each(extractionSources)('%s does not reference execFile or execFileAsync', async (sourcePath) => {
    const source = await fs.readFile(resolve(__dirname, sourcePath), 'utf8')
    expect(source).not.toContain('execFile')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// SPREADSHEET LIBRARY BOUNDARY — one runtime importer, one test fixture builder
// ────────────────────────────────────────────────────────────────────────────
const coreSourceRoot = resolve(__dirname, '../../../..')
const spreadsheetLibraryImporters = [
  'modules/attachments/__integration__/helpers/xlsxWorkbook.ts',
  'modules/attachments/lib/spreadsheetText.ts',
]
const spreadsheetLibraryImport = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]hucre(?:\/[^'"]*)?['"]/

describe('spreadsheet library boundary', () => {
  it('is imported only by the spreadsheet text wrapper and the workbook fixture builder', async () => {
    const entries = await fs.readdir(coreSourceRoot, { recursive: true })
    const importers: string[] = []
    for (const entry of entries) {
      if (!/\.(?:ts|tsx|mts|cts)$/.test(entry)) continue
      const source = await fs.readFile(join(coreSourceRoot, entry), 'utf8')
      if (spreadsheetLibraryImport.test(source)) importers.push(entry.split(sep).join('/'))
    }
    expect(importers.sort()).toEqual(spreadsheetLibraryImporters)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// Extraction behaviour
// ────────────────────────────────────────────────────────────────────────────
describe('extractAttachmentContent', () => {
  const getMammothMock = () => jest.requireMock<{ extractRawText: jest.Mock }>('mammoth')
  const getPdfMock = () => jest.requireMock<{ getDocument: jest.Mock }>('pdfjs-dist/legacy/build/pdf.mjs')

  afterEach(() => {
    getMammothMock().extractRawText.mockReset()
    getPdfMock().getDocument.mockReset()
  })

  it('returns null for image MIME types without any extraction', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('photo.png', 'binary')
    const result = await extractAttachmentContent({ filePath, mimeType: 'image/png' })
    expect(result).toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('reads plain text files directly from disk — no shell-out', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('readme.txt', 'hello world')
    const result = await extractAttachmentContent({ filePath, mimeType: 'text/plain' })
    expect(result).toBe('hello world')
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('reads text/csv directly — no shell-out', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('data.csv', 'a,b\n1,2')
    const result = await extractAttachmentContent({ filePath, mimeType: 'text/csv' })
    expect(result).toBe('a,b\n1,2')
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('strips U+0000 from plain text and keeps every other character', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('nul.txt', 'AB\u0000C\n\tzażółć\u0001 \u0000')
    const result = await extractAttachmentContent({ filePath, mimeType: 'text/plain' })
    expect(result).toBe('ABC\n\tzażółć\u0001')
  })

  it('returns null when plain text holds nothing but U+0000 and whitespace', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('only-nul.txt', ' \u0000\u0000\n')
    const result = await extractAttachmentContent({ filePath, mimeType: 'text/plain' })
    expect(result).toBeNull()
  })

  it('strips U+0000 from the PDF text layer', async () => {
    const mockPage = mockPdfPage({ str: 'Ty\u0000pe3' }, { str: '\u0000font' })
    getPdfMock().getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 1, getPage: jest.fn().mockResolvedValue(mockPage) }),
      destroy: jest.fn().mockResolvedValue(undefined),
    })
    const filePath = await writeTempFile('nul.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/pdf' })
    expect(result).toBe('Type3 font')
  })

  it('strips U+0000 from DOCX text', async () => {
    getMammothMock().extractRawText.mockResolvedValue({ value: 'wo\u0000rd\u0000' })
    const filePath = await writeTempFile('nul.docx', await docxArchive())
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    expect(result).toBe('word')
  })

  it('extracts DOCX content via mammoth (pure-JS) — HUNT-PARSER-01 marker path', async () => {
    getMammothMock().extractRawText.mockResolvedValue({ value: 'HUNT-PARSER-01-MARKER extracted text' })
    const filePath = await writeTempFile('document.docx', await docxArchive())
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    expect(getMammothMock().extractRawText).toHaveBeenCalledWith({ buffer: await fs.readFile(filePath) })
    expect(result).toBe('HUNT-PARSER-01-MARKER extracted text')
  })

  it('returns null for legacy .doc — mammoth does not support binary Word format', async () => {
    const filePath = await writeTempFile('legacy.doc', 'placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/msword' })
    expect(result).toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('returns null for .doc by extension regardless of mime type', async () => {
    const filePath = await writeTempFile('legacy2.doc', 'placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/vnd.ms-word' })
    expect(result).toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('returns null when mammoth returns empty string for DOCX', async () => {
    getMammothMock().extractRawText.mockResolvedValue({ value: '   ' })
    const filePath = await writeTempFile('empty.docx', await docxArchive())
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    expect(result).toBeNull()
  })

  it('returns null when mammoth throws — does not propagate', async () => {
    getMammothMock().extractRawText.mockRejectedValue(new Error('corrupt docx'))
    const filePath = await writeTempFile('bad.docx', await docxArchive())
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    expect(result).toBeNull()
  })

  it('extracts XLSX content in-process — no shell-out', async () => {
    const filePath = await writeTempWorkbook('sheet.xlsx', [['Indeks', 'Cena'], ['CEM-42', '23.50']])
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    expect(result).toBe('## Oferta\nIndeks\tCena\nCEM-42\t23.50')
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('detects macro-enabled workbooks by extension when the MIME type is generic', async () => {
    const filePath = await writeTempWorkbook('sheet.xlsm', [['makro']])
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/octet-stream' })
    expect(result).toBe('## Oferta\nmakro')
  })

  it('applies OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS to XLSX extraction', async () => {
    process.env.OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS = '1'
    try {
      const filePath = join(tmpdir(), 'two-sheets.xlsx')
      await fs.writeFile(
        filePath,
        await buildWorkbook([{ name: 'Pierwszy', rows: [['1']] }, { name: 'Drugi', rows: [['2']] }]),
      )
      const { extractAttachmentContent } = await import('../textExtraction')
      const result = await extractAttachmentContent({ filePath, mimeType: null })
      expect(result).toBe('## Pierwszy\n1')
    } finally {
      delete process.env.OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS
    }
  })

  it('returns null for a corrupt XLSX — does not propagate', async () => {
    const filePath = await writeTempFile('corrupt.xlsx', 'placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    expect(result).toBeNull()
  })

  it.each([
    ['legacy.xls', 'application/vnd.ms-excel'],
    ['binary.xlsb', 'application/vnd.ms-excel.sheet.binary.macroenabled.12'],
    ['open.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ])('returns null for %s — not yet supported, no shell-out', async (name, mimeType) => {
    const filePath = await writeTempFile(name, 'placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType })
    expect(result).toBeNull()
  })

  it('returns null for PPTX — no safe extractor, no shell-out', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('slides.pptx', 'placeholder')
    const result = await extractAttachmentContent({
      filePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    })
    expect(result).toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('returns null for MSG (Outlook) — no safe extractor, no shell-out', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('email.msg', 'placeholder')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/vnd.ms-outlook' })
    expect(result).toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('returns null for unknown binary MIME types', async () => {
    const { extractAttachmentContent } = await import('../textExtraction')
    const filePath = await writeTempFile('binary.bin', 'some bytes')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/x-custom-binary' })
    expect(result).toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('extracts PDF text via pdfjs-dist — no shell-out', async () => {
    const mockPage = mockPdfPage({ str: 'hello' }, { str: ' pdf' })
    const mockPdfDoc = {
      numPages: 1,
      getPage: jest.fn().mockResolvedValue(mockPage),
    }
    const destroy = jest.fn().mockResolvedValue(undefined)
    getPdfMock().getDocument.mockReturnValue({ promise: Promise.resolve(mockPdfDoc), destroy })

    const filePath = await writeTempFile('file.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/pdf' })
    expect(getPdfMock().getDocument).toHaveBeenCalled()
    expect(result).toBe('hello  pdf')
    expect(mockPage.reader.cancel).not.toHaveBeenCalled()
    expect(mockPage.reader.releaseLock).toHaveBeenCalledTimes(1)
    expect(mockPage.cleanup).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('caps PDF page iteration at OM_ATTACHMENT_OCR_MAX_PAGES', async () => {
    process.env.OM_ATTACHMENT_OCR_MAX_PAGES = '2'
    const getPage = jest.fn()
      .mockResolvedValueOnce(mockPdfPage({ str: 'first page' }))
      .mockResolvedValueOnce(mockPdfPage({ str: 'second page' }))
    getPdfMock().getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 9, getPage }),
      destroy: jest.fn().mockResolvedValue(undefined),
    })

    const filePath = await writeTempFile('long.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath, mimeType: 'application/pdf' }))
      .resolves.toBe('first page\nsecond page')
    expect(getPage).toHaveBeenCalledTimes(2)
    expect(getPage).toHaveBeenCalledWith(1)
    expect(getPage).toHaveBeenCalledWith(2)
    delete process.env.OM_ATTACHMENT_OCR_MAX_PAGES
  })

  it.each(['0.5', '1.5', '0', '-1', 'NaN', 'Infinity', '9007199254740992', ''])(
    'uses default limits for invalid configuration %j',
    async (value) => {
      process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_BYTES = value
      process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = value
      const { resolveTextExtractionMaxBytes, resolveTextExtractionMaxChars } = await import('../textExtraction')
      expect(resolveTextExtractionMaxBytes()).toBe(10 * 1024 * 1024)
      expect(resolveTextExtractionMaxChars()).toBe(500_000)
    },
  )

  it.each(['txt', 'pdf', 'docx'])('rejects oversized %s input before parsing', async (extension) => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_BYTES = '4'
    const filePath = await writeTempFile(`oversized.${extension}`, '12345')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBeNull()
    expect(getPdfMock().getDocument).not.toHaveBeenCalled()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('counts PDF page separators and stops reading once the character budget is exhausted', async () => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '8'
    const firstPage = mockPdfPage({ str: 'first' })
    const secondPage = mockPdfPage({ str: 'second' })
    secondPage.reader.read.mockResolvedValueOnce({ done: false, value: { items: [{ str: 'more text' }] } })
    const getPage = jest.fn().mockResolvedValueOnce(firstPage).mockResolvedValueOnce(secondPage)
    const destroy = jest.fn().mockResolvedValue(undefined)
    getPdfMock().getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 3, getPage }), destroy })

    const filePath = await writeTempFile('budget.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBe('first\nse')
    expect(getPage).toHaveBeenCalledTimes(2)
    expect(secondPage.reader.read).toHaveBeenCalledTimes(1)
    expect(secondPage.reader.cancel).toHaveBeenCalledTimes(1)
    expect(secondPage.reader.cancel).toHaveBeenCalledWith(expect.any(Error))
    expect(secondPage.reader.releaseLock).toHaveBeenCalledTimes(1)
    expect(firstPage.cleanup).toHaveBeenCalledTimes(1)
    expect(secondPage.cleanup).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('keeps the next PDF page when trailing whitespace fills the current page budget', async () => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '8'
    const getPage = jest.fn()
      .mockResolvedValueOnce(mockPdfPage({ str: 'first     ' }))
      .mockResolvedValueOnce(mockPdfPage({ str: 'second' }))
    getPdfMock().getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 2, getPage }),
      destroy: jest.fn().mockResolvedValue(undefined),
    })

    const filePath = await writeTempFile('whitespace.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBe('first\nse')
  })

  it('stops extracting when more text follows a full PDF prefix ending in whitespace', async () => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '8'
    const firstPage = mockPdfPage({ str: 'first     ' }, { str: 'continued' })
    const getPage = jest.fn().mockResolvedValueOnce(firstPage).mockResolvedValueOnce(mockPdfPage({ str: 'second' }))
    getPdfMock().getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 2, getPage }),
      destroy: jest.fn().mockResolvedValue(undefined),
    })

    const filePath = await writeTempFile('full-prefix.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBe('first')
    expect(getPage).toHaveBeenCalledTimes(1)
    expect(firstPage.reader.read).toHaveBeenCalledTimes(1)
    expect(firstPage.reader.cancel).toHaveBeenCalledTimes(1)
    expect(firstPage.reader.cancel).toHaveBeenCalledWith(expect.any(Error))
  })

  it('releases the PDF reader and document when a text stream read fails', async () => {
    const page = mockPdfPage({ str: 'ordinary text' })
    page.reader.read.mockRejectedValueOnce(new Error('text stream failed'))
    const getPage = jest.fn().mockResolvedValue(page)
    const destroy = jest.fn().mockResolvedValue(undefined)
    getPdfMock().getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 1, getPage }), destroy })

    const filePath = await writeTempFile('read-error.pdf', '%PDF-1.4 placeholder')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBeNull()
    expect(page.reader.cancel).toHaveBeenCalledTimes(1)
    expect(page.reader.cancel).toHaveBeenCalledWith(expect.any(Error))
    expect(page.reader.releaseLock).toHaveBeenCalledTimes(1)
    expect(page.cleanup).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('rejects DOCX input whose expanded size exceeds the limit before invoking Mammoth', async () => {
    const archive = await docxArchive(' '.repeat(1024))
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_BYTES = String(archive.length)
    const filePath = await writeTempFile('over-budget.docx', archive)
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('counts DOCX expansion across entries', async () => {
    const zip = new JSZip()
    zip.file('word/document.xml', ' '.repeat(512))
    zip.file('word/styles.xml', ' '.repeat(512))
    const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_BYTES = '600'
    const filePath = await writeTempFile('aggregate.docx', archive)
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBeNull()
    expect(getMammothMock().extractRawText).not.toHaveBeenCalled()
  })

  it('truncates Mammoth output when a DOCX passes the expanded-input check', async () => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '4'
    getMammothMock().extractRawText.mockResolvedValue({ value: 'document text' })
    const filePath = await writeTempFile('truncated.docx', await docxArchive())
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath })).resolves.toBe('docu')
  })

  it('rejects a highly compressed PDF stream bomb before invoking pdfjs-dist and reports to telemetry', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime(createMockTelemetryRuntime(reportError))
    const inflated = Buffer.alloc(16 * 1024 * 1024, 0x20)
    const compressed = deflateSync(inflated, { level: 9 })
    const pdfBomb = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const filePath = await writeTempFile('bomb.pdf', pdfBomb)
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath, mimeType: 'application/pdf' })).resolves.toBeNull()
    expect(getPdfMock().getDocument).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledTimes(1)
    const [reportedError, reportedContext] = reportError.mock.calls[0]
    expect(reportedError).toBeInstanceOf(PdfExpansionBudgetExceededError)
    expect(reportedContext).toEqual({
      module: 'attachments',
      code: 'attachments.pdf_expansion_budget_exceeded',
      attributes: {
        reason: expect.any(String),
        maxBytes: expect.any(Number),
        expandedBytes: expect.any(Number),
      },
    })
    expect(reportedContext.attributes).not.toHaveProperty('filePath')
    expect(JSON.stringify(reportedContext)).not.toContain(filePath)
  })

  it('rejects a nested Form XObject PDF bomb before invoking pdfjs-dist and reports to telemetry', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime(createMockTelemetryRuntime(reportError))
    const pageContent = 'q /F1 Do Q\n'.repeat(13)
    const form1Content = 'q /F2 Do Q\n'.repeat(13)
    const form2Content = 'q /F3 Do Q\n'.repeat(13)
    const form3Content = 'BT /Helv 12 Tf (leaf) Tj ET'
    const nestedFormPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>\nendobj',
        `4 0 obj\n<< /Length ${pageContent.length} >>\nstream\n${pageContent}\nendstream\nendobj`,
        `5 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${form1Content.length} >>\nstream\n${form1Content}\nendstream\nendobj`,
        `6 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${form2Content.length} >>\nstream\n${form2Content}\nendstream\nendobj`,
        `7 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${form3Content.length} >>\nstream\n${form3Content}\nendstream\nendobj`,
        'trailer\n<< /Root 1 0 R >>\n%%EOF',
      ].join('\n'),
      'latin1',
    )
    const filePath = await writeTempFile('nested-forms.pdf', nestedFormPdf)
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath, mimeType: 'application/pdf' })).resolves.toBeNull()
    expect(getPdfMock().getDocument).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledTimes(1)
    const [reportedError, reportedContext] = reportError.mock.calls[0]
    expect(reportedError).toBeInstanceOf(PdfExpansionBudgetExceededError)
    expect(reportedContext).toEqual({
      module: 'attachments',
      code: 'attachments.pdf_expansion_budget_exceeded',
      attributes: {
        reason: 'too_many_form_invocations',
        maxBytes: expect.any(Number),
        expandedBytes: expect.any(Number),
      },
    })
  })

  it('returns null and reports to telemetry when PDF pdfjs extraction fails — does not propagate', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime(createMockTelemetryRuntime(reportError))
    const destroy = jest.fn().mockResolvedValue(undefined)
    const pdfError = new Error('corrupt pdf')
    getPdfMock().getDocument.mockImplementation(() => {
      const rejection = new Promise<never>((_, reject) =>
        queueMicrotask(() => reject(pdfError)),
      )
      return { promise: rejection, destroy }
    })
    const filePath = await writeTempFile('bad.pdf', 'not a pdf')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/pdf' })
    expect(result).toBeNull()
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(pdfError, {
      module: 'attachments',
      code: 'attachments.pdf_text_extraction_failed',
    })
  })

  it('preserves the null fallback when telemetry reportError throws', async () => {
    const reportError = jest.fn(() => {
      throw new Error('telemetry sink unavailable')
    })
    registerTelemetryRuntime(createMockTelemetryRuntime(reportError))
    const destroy = jest.fn().mockResolvedValue(undefined)
    getPdfMock().getDocument.mockImplementation(() => {
      const rejection = new Promise<never>((_, reject) =>
        queueMicrotask(() => reject(new Error('corrupt pdf'))),
      )
      return { promise: rejection, destroy }
    })
    const filePath = await writeTempFile('bad-telemetry.pdf', 'not a pdf')
    const { extractAttachmentContent } = await import('../textExtraction')
    await expect(extractAttachmentContent({ filePath, mimeType: 'application/pdf' })).resolves.toBeNull()
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('reports reader.cancel failures to telemetry while preserving truncated text and cleanup', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime(createMockTelemetryRuntime(reportError))
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '8'
    const cancelError = new Error('stream cancel failed')
    const cancel = jest.fn().mockRejectedValue(cancelError)
    const releaseLock = jest.fn()
    const cleanup = jest.fn()
    const destroy = jest.fn().mockResolvedValue(undefined)
    const read = jest.fn().mockResolvedValueOnce({
      done: false,
      value: { items: [{ str: 'Hello world from truncated PDF' }] },
    })
    getPdfMock().getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: jest.fn().mockResolvedValue({
          streamTextContent: () => ({
            getReader: () => ({ read, cancel, releaseLock }),
          }),
          cleanup,
        }),
      }),
      destroy,
    })

    const filePath = await writeTempFile('cancel-fail.pdf', '%PDF-1.4\n%%EOF')
    const { extractAttachmentContent } = await import('../textExtraction')
    const result = await extractAttachmentContent({ filePath, mimeType: 'application/pdf' })
    expect(result).toBe('Hello wo')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(cancelError, {
      module: 'attachments',
      code: 'attachments.pdf_text_extraction_failed',
    })
  })

  it('cancels the real pdfjs-dist stream cleanly on early character-budget truncation without deadlocking destroy()', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const page = doc.addPage([612, 792])
    // 1,500 text items exceeds pdfjs-dist's streamTextContent highWaterMark (100)
    for (let i = 0; i < 1_500; i += 1) {
      page.drawText(`Item_${i}`, { x: 20 + (i % 10) * 55, y: 780 - (i % 70) * 10, size: 6, font })
    }
    const filePath = await writeTempFile('backpressure.pdf', Buffer.from(await doc.save()))
    const modulePath = resolve(__dirname, '../textExtraction.ts')
    const script = `
      import { pathToFileURL } from 'node:url'
      const [modPath, pdfPath] = process.argv.slice(1)
      process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '40'
      const { extractAttachmentContent } = await import(pathToFileURL(modPath).href)
      const text = await extractAttachmentContent({ filePath: pdfPath, mimeType: 'application/pdf' })
      process.stdout.write(JSON.stringify({ text }))
    `
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, modulePath, filePath],
      {
        cwd: resolve(__dirname, '../../../../../..'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    )
    const parsed = JSON.parse(output) as { text: string | null }
    expect(parsed.text).toBeTruthy()
    expect(parsed.text!.length).toBeLessThanOrEqual(40)
    expect(parsed.text).toContain('Item_0')
  }, 35_000)
})
