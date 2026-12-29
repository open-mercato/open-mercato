/** @jest-environment node */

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

const MAX_RENDER_PIXELS = 8_000_000

function mockPdfWithPage(baseWidth: number, baseHeight: number) {
  const canvasSizes: Array<{ width: number; height: number }> = []
  const pdfDocument = {
    numPages: 1,
    canvasFactory: {
      create: (width: number, height: number) => {
        canvasSizes.push({ width, height })
        return { canvas: { toBuffer: () => Buffer.from('png') }, context: {} }
      },
      destroy: () => undefined,
    },
    getPage: async () => ({
      cleanup: () => undefined,
      getTextContent: async () => ({ items: [] }),
      streamTextContent: () => ({
        getReader: () => {
          let done = false
          return {
            read: async () => (done ? { done: true, value: undefined } : ((done = true), { done: false, value: { items: [] } })),
          }
        },
      }),
      getViewport: ({ scale }: { scale: number }) => ({ width: baseWidth * scale, height: baseHeight * scale }),
      render: () => ({ promise: Promise.resolve() }),
    }),
  }
  mockGetDocument.mockReturnValue({ promise: Promise.resolve(pdfDocument), destroy: async () => undefined })
  return canvasSizes
}

describe('preparePdfPagesForOcr render canvas bounds', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockStat.mockResolvedValue({ size: 4 })
    mockReadFile.mockResolvedValue(Buffer.from('%PDF'))
  })

  it('AC-1: a page declaring a huge MediaBox renders on a canvas within MAX_RENDER_PIXELS', async () => {
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const canvasSizes = mockPdfWithPage(100_000, 100_000)
    await preparePdfPagesForOcr('/tmp/huge.pdf')
    expect(canvasSizes).toHaveLength(1)
    const [{ width, height }] = canvasSizes
    expect(Math.floor(width) * Math.floor(height)).toBeLessThanOrEqual(MAX_RENDER_PIXELS)
  })

  it('AC-2: a page with an extreme aspect ratio renders on a canvas whose sides are bounded', async () => {
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const canvasSizes = mockPdfWithPage(1_000_000_000, 1)
    await preparePdfPagesForOcr('/tmp/strip.pdf')
    expect(canvasSizes).toHaveLength(1)
    const [{ width, height }] = canvasSizes
    expect(Math.max(width, height)).toBeLessThanOrEqual(16_384)
    expect(Math.floor(width) * Math.floor(height)).toBeLessThanOrEqual(MAX_RENDER_PIXELS)
  })

  it('AC-3: a regular A4 page keeps its high-resolution render scale', async () => {
    const { preparePdfPagesForOcr } = await import('../pdfProcessing')
    const canvasSizes = mockPdfWithPage(595, 842)
    await preparePdfPagesForOcr('/tmp/a4.pdf')
    expect(canvasSizes).toHaveLength(1)
    const [{ width, height }] = canvasSizes
    expect(height).toBeCloseTo(2200, 0)
    expect(width).toBeGreaterThan(1500)
  })
})
