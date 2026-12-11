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

  it('routes managed host OCR for explicit non-OpenAI provider with distinct provenance id and respects off', async () => {
    const {
      defineOcrProvider,
      defineOcrProviderRegistration,
      OCR_PROVIDER_CONTRACT_VERSION,
      OCR_PROVIDER_ENV,
      resetOcrProviderRuntimeForTests,
      setOcrProviderRegistrations,
    } = await import('@open-mercato/shared/lib/ocr/provider')
    const { z } = await import('zod')

    const prevProvider = process.env[OCR_PROVIDER_ENV]
    const prevKey = process.env.OPENAI_API_KEY
    const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
    try {
      setOcrProviderRegistrations([
        defineOcrProviderRegistration({
          packageMetadata: {
            name: '@open-mercato/enterprise-ocr-provider-tesseract',
            version: '0.11.0',
            openMercato: {
              ocrProvider: {
                contractVersion: 1,
                id: 'open-mercato/tesseract',
                edition: 'enterprise',
                label: 'Tesseract',
                processingLocation: 'on-host',
                acceptsPartitionModelOverride: false,
              },
            },
          },
          load: async () =>
            defineOcrProvider({
              contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
              id: 'open-mercato/tesseract',
              edition: 'enterprise',
              label: 'Tesseract',
              processingLocation: 'on-host',
              acceptsPartitionModelOverride: false,
              supportedMediaTypes: ['image/png'],
              settingsSchema: z.object({}),
              create: () => ({
                id: 'open-mercato/tesseract',
                label: 'Tesseract',
                processingLocation: 'on-host',
                acceptsPartitionModelOverride: false,
                supportedMediaTypes: ['image/png'],
                async recognizePage() {
                  return { text: 'Local Tesseract Text' }
                },
              }),
            }),
          settings: () => ({}),
        }),
      ])

      const emptyContainer = {
        hasRegistration: () => false,
        resolve: () => {
          throw new Error('not registered')
        },
      } as unknown as AwilixContainer

      process.env[OCR_PROVIDER_ENV] = 'open-mercato/tesseract'
      process.env.OPENAI_API_KEY = 'sk-ignored'
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
      const blockedProvider = resolveDefaultOcrProvider(emptyContainer)
      await expect(
        blockedProvider.extract({
          buffer: Buffer.from([137, 80, 78, 71]),
          mimeType: 'image/png',
          scope: { tenantId: 't-1', organizationId: 'o-1' },
        }),
      ).rejects.toThrow(/edition_unavailable/i)

      process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
      const provider = resolveDefaultOcrProvider(emptyContainer)
      const result = await provider.extract({
        buffer: Buffer.from([137, 80, 78, 71]),
        mimeType: 'image/png',
        scope: { tenantId: 't-1', organizationId: 'o-1' },
      })
      expect(result.text).toBe('Local Tesseract Text')
      expect(provider.id).toBe('ocr_tesseract')

      process.env[OCR_PROVIDER_ENV] = 'off'
      const offProvider = resolveDefaultOcrProvider(emptyContainer)
      await expect(
        offProvider.extract({
          buffer: Buffer.from([137, 80, 78, 71]),
          mimeType: 'image/png',
          scope: { tenantId: 't-1', organizationId: 'o-1' },
        }),
      ).rejects.toThrow(/disabled/i)
    } finally {
      await resetOcrProviderRuntimeForTests()
      if (prevProvider === undefined) delete process.env[OCR_PROVIDER_ENV]
      else process.env[OCR_PROVIDER_ENV] = prevProvider
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevKey
      if (prevEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
      else process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
    }
  })
})
