/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import {
  OpenAiVisionOcrProvider,
  resolveDefaultOcrProvider,
  type OcrServiceLike,
} from '../lib/context/documentOcrProvider'

describe('agent_orchestrator DocumentOcrProvider baseline characterization', () => {
  it('preserves ocr_openai_vision id and splits multi-page markers into per-page blocks', async () => {
    const service: OcrServiceLike = {
      available: true,
      processFile: jest.fn(async () => ({
        content: '--- Page 1 ---\n\nInvoice #100\n\n--- Page 2 ---\n\nTotal: $42.00',
        pageCount: 2,
      })),
    }

    const provider = new OpenAiVisionOcrProvider(service)
    expect(provider.id).toBe('ocr_openai_vision')

    const result = await provider.extract({
      buffer: Buffer.from('%PDF-1.4'),
      mimeType: 'application/pdf',
      fileName: 'invoice.pdf',
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    })

    expect(service.processFile).toHaveBeenCalledTimes(1)
    expect(result.pages).toEqual([
      { page: 1, blocks: [{ text: 'Invoice #100', page: 1 }] },
      { page: 2, blocks: [{ text: 'Total: $42.00', page: 2 }] },
    ])
  })

  it('fails closed when the underlying OCR service is unavailable', async () => {
    const service: OcrServiceLike = {
      available: false,
      processFile: jest.fn(),
    }
    const provider = new OpenAiVisionOcrProvider(service)
    await expect(
      provider.extract({
        buffer: Buffer.from([1, 2, 3]),
        mimeType: 'image/png',
        scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      }),
    ).rejects.toThrow(/not configured/i)
    expect(service.processFile).not.toHaveBeenCalled()
  })

  it('resolves container-registered ocrService before env fallback', async () => {
    const customService: OcrServiceLike = {
      available: true,
      processFile: jest.fn(async () => ({ content: 'Container text', pageCount: 1 })),
    }
    const container = {
      hasRegistration: jest.fn((name: string) => name === 'ocrService'),
      resolve: jest.fn(() => customService),
    } as unknown as AwilixContainer

    const provider = resolveDefaultOcrProvider(container)
    const result = await provider.extract({
      buffer: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    })

    expect(result.text).toBe('Container text')
    expect(customService.processFile).toHaveBeenCalledTimes(1)
  })
})
