/** @jest-environment node */
import { deflateSync } from 'node:zlib'
import { PdfExpansionBudgetExceededError } from '../pdfExpansionBudget'

const mockReadFile = jest.fn()
const mockStat = jest.fn()
const mockGetDocument = jest.fn()

jest.mock('fs/promises', () => ({
  __esModule: true,
  default: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
    stat: (...args: unknown[]) => mockStat(...args),
  },
}))

jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: (...args: unknown[]) => mockGetDocument(...args),
}))

type FakePageSpec = { text: string } | { items: string[] }

function pageItems(spec: FakePageSpec): Array<{ str: string }> {
  return 'items' in spec ? spec.items.map((str) => ({ str })) : [{ str: spec.text }]
}

function createFakePdf(pages: FakePageSpec[]) {
  const requestedPages: number[] = []
  const renderedPages: number[] = []
  const fullTextLayerReads: number[] = []
  const streamedTextLayerReads: number[] = []
  const pdfDocument = {
    numPages: pages.length,
    canvasFactory: {
      create: () => ({ canvas: { toBuffer: () => Buffer.from('png') }, context: {} }),
      destroy: () => undefined,
    },
    getPage: async (pageNumber: number) => {
      requestedPages.push(pageNumber)
      return {
        cleanup: () => undefined,
        getTextContent: async () => {
          fullTextLayerReads.push(pageNumber)
          return { items: pageItems(pages[pageNumber - 1]) }
        },
        streamTextContent: () => {
          streamedTextLayerReads.push(pageNumber)
          const items = pageItems(pages[pageNumber - 1])
          let offset = 0
          return {
            getReader: () => ({
              read: async () => {
                if (offset >= items.length) return { done: true, value: undefined }
                const chunk = items.slice(offset, offset + 2)
                offset += chunk.length
                return { done: false, value: { items: chunk } }
              },
              cancel: async () => undefined,
            }),
          }
        },
        getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 100 * scale }),
        render: () => {
          renderedPages.push(pageNumber)
          return { promise: Promise.resolve() }
        },
      }
    },
  }
  mockGetDocument.mockReturnValue({ promise: Promise.resolve(pdfDocument), destroy: async () => undefined })
  return { requestedPages, renderedPages, fullTextLayerReads, streamedTextLayerReads }
}

describe('preparePdfPagesForOcr page selection', () => {
  const previousMaxPages = process.env.OM_ATTACHMENT_OCR_MAX_PAGES
  const previousMaxChars = process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_ATTACHMENT_OCR_MAX_PAGES
    delete process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS
    mockStat.mockResolvedValue({ size: 4 })
    mockReadFile.mockResolvedValue(Buffer.from('%PDF'))
  })

  afterAll(() => {
    if (previousMaxPages === undefined) delete process.env.OM_ATTACHMENT_OCR_MAX_PAGES
    else process.env.OM_ATTACHMENT_OCR_MAX_PAGES = previousMaxPages
    if (previousMaxChars === undefined) delete process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS
    else process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = previousMaxChars
  })

  it('processes every page up to the cap by default', async () => {
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const fake = createFakePdf([{ text: 'one' }, { text: '' }, { text: 'three' }])
    const result = await preparePdfPagesForOcr('/tmp/doc.pdf')
    expect(fake.requestedPages).toEqual([1, 2, 3])
    expect(fake.renderedPages).toEqual([2])
    expect(result.pages.map((page) => [page.pageNumber, page.extractedText, page.imageBuffer !== null])).toEqual([
      [1, 'one', false],
      [2, null, true],
      [3, 'three', false],
    ])
  })

  it('processes only the selected, in-range pages, capped by OM_ATTACHMENT_OCR_MAX_PAGES', async () => {
    process.env.OM_ATTACHMENT_OCR_MAX_PAGES = '2'
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const fake = createFakePdf([{ text: 'one' }, { text: '' }, { text: 'three' }, { text: '' }])
    const result = await preparePdfPagesForOcr('/tmp/doc.pdf', { pageNumbers: [4, 0, 2, 9, 2, 3] })
    expect(fake.requestedPages).toEqual([2, 3])
    expect(result.pages.map((page) => page.pageNumber)).toEqual([2, 3])
  })

  it('renders pages with a sparse text layer when alwaysRender is set', async () => {
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const fake = createFakePdf([{ text: 'one' }, { text: '7' }])
    const result = await preparePdfPagesForOcr('/tmp/doc.pdf', { pageNumbers: [2], alwaysRender: true })
    expect(fake.renderedPages).toEqual([2])
    expect(result.pages).toEqual([{ pageNumber: 2, extractedText: null, imageBuffer: Buffer.from('png') }])
  })

  it('AC-1: stops reading the text layer once the character budget is spent', async () => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '20'
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const fake = createFakePdf([
      { items: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'] },
      { text: 'second page' },
    ])
    const result = await preparePdfPagesForOcr('/tmp/doc.pdf')
    expect(fake.fullTextLayerReads).toEqual([])
    expect(fake.streamedTextLayerReads).toEqual([1])
    expect(fake.requestedPages).toEqual([1])
    expect(fake.renderedPages).toEqual([])
    expect(result.pages).toEqual([{ pageNumber: 1, extractedText: 'alpha beta gamma del', imageBuffer: null }])
  })

  it('AC-1: shares one character budget across pages', async () => {
    process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS = '12'
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const fake = createFakePdf([{ text: 'one two' }, { text: 'three four' }, { text: 'five' }])
    const result = await preparePdfPagesForOcr('/tmp/doc.pdf')
    expect(fake.requestedPages).toEqual([1, 2])
    expect(result.pages.map((page) => [page.pageNumber, page.extractedText])).toEqual([
      [1, 'one two'],
      [2, 'three'],
    ])
    const total = result.pages.reduce((sum, page) => sum + (page.extractedText?.length ?? 0), 0)
    expect(total).toBeLessThanOrEqual(12)
  })

  it('AC-2: does not read the text layer when every page is rendered', async () => {
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const fake = createFakePdf([{ items: ['alpha', 'beta', 'gamma'] }])
    const result = await preparePdfPagesForOcr('/tmp/doc.pdf', { alwaysRender: true })
    expect(fake.fullTextLayerReads).toEqual([])
    expect(fake.streamedTextLayerReads).toEqual([])
    expect(result.pages).toEqual([{ pageNumber: 1, extractedText: null, imageBuffer: Buffer.from('png') }])
  })

  it('rejects a compressed PDF bomb before invoking pdfjs-dist', async () => {
    const compressed = deflateSync(Buffer.alloc(2 * 1024 * 1024, 0x20), { level: 9 })
    const bomb = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    mockStat.mockResolvedValueOnce({ size: bomb.length })
    mockReadFile.mockResolvedValueOnce(bomb)

    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    await expect(preparePdfPagesForOcr('/tmp/bomb.pdf')).rejects.toBeInstanceOf(PdfExpansionBudgetExceededError)
    expect(mockGetDocument).not.toHaveBeenCalled()
  })

  it('rejects a nested Form XObject PDF bomb before invoking pdfjs-dist on the OCR path', async () => {
    const pageContent = 'q /F1 Do Q\n'.repeat(13)
    const form1Content = 'q /F2 Do Q\n'.repeat(13)
    const form2Content = 'q /F3 Do Q\n'.repeat(13)
    const form3Content = 'BT (leaf) Tj ET'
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
    mockStat.mockResolvedValueOnce({ size: nestedFormPdf.length })
    mockReadFile.mockResolvedValueOnce(nestedFormPdf)

    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    await expect(preparePdfPagesForOcr('/tmp/nested-form-bomb.pdf')).rejects.toMatchObject({
      reason: 'too_many_form_invocations',
    })
    expect(mockGetDocument).not.toHaveBeenCalled()
  })

  it('rejects an oversized PDF via fs.stat before reading the file into memory', async () => {
    mockStat.mockResolvedValueOnce({ size: 20 * 1024 * 1024 })
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    await expect(preparePdfPagesForOcr('/tmp/oversized.pdf', { maxBytes: 1024 })).rejects.toMatchObject({
      reason: 'input_too_large',
    })
    expect(mockReadFile).not.toHaveBeenCalled()
    expect(mockGetDocument).not.toHaveBeenCalled()
  })
})
