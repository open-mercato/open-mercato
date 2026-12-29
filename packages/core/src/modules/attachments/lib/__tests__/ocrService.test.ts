/** @jest-environment node */

const mockGenerateText = jest.fn()
const mockClientFactory = jest.fn((_model: string) => 'mock-model')
const mockPreparePdfPagesForOcr = jest.fn()
const mockReadFile = jest.fn()

jest.mock('ai', () => ({
  generateText: (...args: unknown[]) => mockGenerateText(...args),
}))

jest.mock('fs/promises', () => ({
  __esModule: true,
  default: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
  },
}))

jest.mock('@ai-sdk/openai', () => ({
  createOpenAI: jest.fn(() => mockClientFactory),
}))

jest.mock('../pdfProcessing', () => ({
  preparePdfPagesForOcr: (...args: unknown[]) => mockPreparePdfPagesForOcr(...args),
}))

describe('attachments OCR service hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OPENAI_API_KEY
    mockReadFile.mockResolvedValue(Buffer.from([4, 5, 6]))
  })

  it('uses LLM OCR for image and PDF uploads', async () => {
    const { shouldUseLlmOcr } = await import('../ocrService')
    expect(shouldUseLlmOcr('image/png', 'scan.png')).toBe(true)
    expect(shouldUseLlmOcr('application/pdf', 'scan.pdf')).toBe(true)
    expect(shouldUseLlmOcr(null, 'scan.pdf')).toBe(true)
    expect(shouldUseLlmOcr('application/zip', 'archive.zip')).toBe(false)
  })

  it('uses pdfjs text extraction before OCR when PDF text is available', async () => {
    const { OcrService } = await import('../ocrService')
    mockPreparePdfPagesForOcr.mockResolvedValue({
      pageCount: 2,
      pages: [
        { pageNumber: 1, extractedText: 'First page text', imageBuffer: null },
        { pageNumber: 2, extractedText: 'Second page text', imageBuffer: null },
      ],
    })

    const service = new OcrService({ apiKey: 'test-key' })
    const result = await service.processFile({
      filePath: '/tmp/document.pdf',
      mimeType: 'application/pdf',
    })

    expect(mockPreparePdfPagesForOcr).toHaveBeenCalledWith('/tmp/document.pdf')
    expect(mockGenerateText).not.toHaveBeenCalled()
    expect(result).toEqual(
      expect.objectContaining({
        pageCount: 2,
        content: '--- Page 1 ---\n\nFirst page text\n\n--- Page 2 ---\n\nSecond page text',
      }),
    )
  })

  it('renders scanned PDF pages through image OCR when text extraction is empty', async () => {
    const { OcrService } = await import('../ocrService')
    mockPreparePdfPagesForOcr.mockResolvedValue({
      pageCount: 1,
      pages: [
        { pageNumber: 1, extractedText: null, imageBuffer: Buffer.from([1, 2, 3]) },
      ],
    })
    mockGenerateText.mockResolvedValue({
      text: 'OCR page content',
    })

    const service = new OcrService({ apiKey: 'test-key' })
    const result = await service.processFile({
      filePath: '/tmp/scan.pdf',
      mimeType: 'application/pdf',
    })

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'mock-model',
        maxRetries: 0,
        maxOutputTokens: expect.any(Number),
        abortSignal: expect.any(AbortSignal),
        messages: [
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([
              expect.objectContaining({
                type: 'image',
                image: expect.stringContaining('data:image/png;base64,'),
              }),
            ]),
          }),
        ],
      }),
    )
    expect(result).toEqual(
      expect.objectContaining({
        pageCount: 1,
        content: 'OCR page content',
      }),
    )
  })

  it('still delegates image uploads to image OCR', async () => {
    const { OcrService } = await import('../ocrService')
    mockGenerateText.mockResolvedValue({
      text: 'image OCR text',
    })

    const service = new OcrService({ apiKey: 'test-key' })
    const result = await service.processImage({
      filePath: '/tmp/scan.png',
      mimeType: 'image/png',
    })

    expect(result).toEqual(
      expect.objectContaining({
        content: 'image OCR text',
      }),
    )
  })
  it('exposes buffer OCR through processImageBuffer with the default model and media type', async () => {
    const { OcrService } = await import('../ocrService')
    mockGenerateText.mockResolvedValue({ text: '  buffer OCR text  ' })

    const service = new OcrService({ apiKey: 'test-key', model: 'default-vision' })
    const defaultText = await service.processImageBuffer({ imageBuffer: Buffer.from([7, 8, 9]) })
    const customText = await service.processImageBuffer({
      imageBuffer: Buffer.from([7, 8, 9]),
      mediaType: 'image/jpeg',
      model: 'custom-vision',
    })

    expect(defaultText).toBe('buffer OCR text')
    expect(customText).toBe('buffer OCR text')
    expect(mockClientFactory).toHaveBeenNthCalledWith(1, 'default-vision')
    expect(mockClientFactory).toHaveBeenNthCalledWith(2, 'custom-vision')
    const imageOf = (callIndex: number) => mockGenerateText.mock.calls[callIndex][0].messages[0].content[0].image
    expect(imageOf(0)).toMatch(/^data:image\/png;base64,/)
    expect(imageOf(1)).toMatch(/^data:image\/jpeg;base64,/)
    expect(mockReadFile).not.toHaveBeenCalled()
  })

  it('reports a provider timeout as a timeout, not as an API key problem', async () => {
    const { OcrService } = await import('../ocrService')
    mockGenerateText.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )

    const service = new OcrService({ apiKey: 'test-key' })
    const error = await service
      .processImage({ filePath: '/tmp/scan.png', mimeType: 'image/png' })
      .then(() => null, (err: Error) => err)

    expect(error?.message).toMatch(/timed out/i)
    expect(error?.message).not.toContain('OPENAI_API_KEY')
  })

  it('reports an aborted provider call as aborted, not as an API key problem', async () => {
    const { OcrService } = await import('../ocrService')
    const controller = new AbortController()
    controller.abort()
    mockGenerateText.mockRejectedValue(controller.signal.reason)

    const service = new OcrService({ apiKey: 'test-key' })
    const error = await service
      .processImage({ filePath: '/tmp/scan.png', mimeType: 'image/png' })
      .then(() => null, (err: Error) => err)

    expect(error?.message).toMatch(/aborted/i)
    expect(error?.message).not.toContain('OPENAI_API_KEY')
  })

  it('characterizes unset-selector legacy precedence (opts.model -> OCR_MODEL -> gpt-4o), OCR_DEFAULT_PROMPT, and missing-key behavior', async () => {
    const previousModel = process.env.OCR_MODEL
    const previousPrompt = process.env.OCR_DEFAULT_PROMPT
    try {
      const { OcrService } = await import('../ocrService')
      const unavailable = new OcrService()
      expect(unavailable.available).toBe(false)
      await expect(
        unavailable.processImageBuffer({ imageBuffer: Buffer.from([1, 2, 3]) }),
      ).rejects.toThrow(/Missing OPENAI_API_KEY/)

      process.env.OCR_MODEL = 'gpt-4o-mini'
      process.env.OCR_DEFAULT_PROMPT = 'Custom OCR prompt'
      mockGenerateText.mockResolvedValueOnce({ text: '  extracted text  ' })
      const envService = new OcrService({ apiKey: 'test-key' })
      const text = await envService.processImageBuffer({ imageBuffer: Buffer.from([1, 2, 3]) })
      expect(text).toBe('extracted text')
      expect(mockClientFactory).toHaveBeenCalledWith('gpt-4o-mini')
      expect(mockGenerateText).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              content: expect.arrayContaining([
                expect.objectContaining({ type: 'text', text: 'Custom OCR prompt' }),
              ]),
            }),
          ],
        }),
      )

      const unsupported = await envService.processFile({
        filePath: '/tmp/archive.zip',
        mimeType: 'application/zip',
      })
      expect(unsupported).toBeNull()
    } finally {
      if (previousModel === undefined) delete process.env.OCR_MODEL
      else process.env.OCR_MODEL = previousModel
      if (previousPrompt === undefined) delete process.env.OCR_DEFAULT_PROMPT
      else process.env.OCR_DEFAULT_PROMPT = previousPrompt
    }
  })
})
