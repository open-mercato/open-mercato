/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import {
  defineOcrProvider,
  defineOcrProviderRegistration,
  OCR_PROVIDER_CONTRACT_VERSION,
  OCR_PROVIDER_ENV,
  resetOcrProviderRuntimeForTests,
  setOcrProviderRegistrations,
} from '@open-mercato/shared/lib/ocr/provider'
import { CONFORMANCE_SAMPLE_PNG } from '@open-mercato/shared/lib/ocr/conformance'
import { isAttachmentOcrAvailable, resolveAttachmentOcrHost } from '../ocrHost'
import { preparePdfPagesForOcr } from '../pdfProcessing'
import { processAttachmentOcr } from '../ocrQueue'
import { createOcrStructureEngine, DocumentStructureOcrProviderFailedError } from '../documentStructure/engines/ocr'
import type { StorageDriver } from '../drivers/types'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))
jest.mock('../pdfProcessing', () => ({ preparePdfPagesForOcr: jest.fn() }))

function registerStubProvider(recognizeSpy: jest.Mock) {
  const def = defineOcrProvider({
    contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
    id: 'open-mercato/stub-local',
    edition: 'oss',
    label: 'Stub Local OCR',
    processingLocation: 'on-host',
    acceptsPartitionModelOverride: false,
    supportedMediaTypes: ['image/png', 'image/jpeg'],
    settingsSchema: z.object({}),
    create: () => ({
      id: 'open-mercato/stub-local',
      label: 'Stub Local OCR',
      processingLocation: 'on-host',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: ['image/png', 'image/jpeg'],
      async recognizePage(input) {
        recognizeSpy(input)
        return { text: 'Stub Recognized Content' }
      },
    }),
  })
  setOcrProviderRegistrations([
    defineOcrProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/ocr-provider-stub-local',
        version: '0.11.0',
        openMercato: {
          ocrProvider: {
            contractVersion: 1,
            id: 'open-mercato/stub-local',
            edition: 'oss',
            label: 'Stub Local OCR',
            processingLocation: 'on-host',
            acceptsPartitionModelOverride: false,
          },
        },
      },
      load: async () => def,
      settings: () => ({}),
    }),
  ])
}

describe('attachments OCR host facade and stale-job guards', () => {
  const prevProvider = process.env[OCR_PROVIDER_ENV]
  const prevOpenAi = process.env.OPENAI_API_KEY

  afterEach(async () => {
    await resetOcrProviderRuntimeForTests()
    mockReportError.mockClear()
    if (prevProvider === undefined) delete process.env[OCR_PROVIDER_ENV]
    else process.env[OCR_PROVIDER_ENV] = prevProvider
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAi
  })

  it('routes to an explicitly selected on-host provider even when OPENAI_API_KEY is present and omits legacy modelOverride', async () => {
    const spy = jest.fn()
    registerStubProvider(spy)
    process.env[OCR_PROVIDER_ENV] = 'open-mercato/stub-local'
    process.env.OPENAI_API_KEY = 'sk-must-not-be-used'

    expect(await isAttachmentOcrAvailable()).toBe(true)
    const host = await resolveAttachmentOcrHost()
    expect(host.kind).toBe('ready')
    if (host.kind !== 'ready') return
    expect(host.provenance).toEqual({ providerId: 'open-mercato/stub-local', packageVersion: '0.11.0' })
    expect(host.processor.acceptsPartitionModelOverride).toBe(false)

    const text = await host.processor.processImageBuffer({
      imageBuffer: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      model: 'gpt-4o',
    })
    expect(text).toBe('Stub Recognized Content')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0].modelOverride).toBeUndefined()
  })

  it('reports a failed PDF page without sending provider error content and returns the remaining pages', async () => {
    const recognize = jest.fn()
      .mockImplementationOnce(() => { throw new Error('synthetic private page and credential') })
      .mockImplementationOnce(() => undefined)
    registerStubProvider(recognize)
    jest.mocked(preparePdfPagesForOcr).mockResolvedValueOnce({
      pageCount: 2,
      pages: [
        { pageNumber: 1, imageBuffer: CONFORMANCE_SAMPLE_PNG, extractedText: null },
        { pageNumber: 2, imageBuffer: CONFORMANCE_SAMPLE_PNG, extractedText: null },
      ],
    })
    const host = await resolveAttachmentOcrHost({ [OCR_PROVIDER_ENV]: 'open-mercato/stub-local' })
    if (host.kind !== 'ready') throw new Error('[internal] Expected the OCR test provider')
    await expect(host.processor.processPdf({ filePath: '/private/document.pdf', mimeType: 'application/pdf' }))
      .resolves.toMatchObject({ content: '--- Page 2 ---\n\nStub Recognized Content', pageCount: 2 })
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('[internal] Failed to process PDF page via managed OCR provider'),
      {
        module: 'attachments',
        code: 'attachments.ocr_page_failed',
        attributes: { providerId: 'open-mercato/stub-local', pageNumber: 1 },
      },
    )
  })

  it('disables OCR completely when OM_DOCUMENT_OCR_PROVIDER=off even when OPENAI_API_KEY is present', async () => {
    process.env[OCR_PROVIDER_ENV] = 'off'
    process.env.OPENAI_API_KEY = 'sk-must-not-be-used'

    expect(await isAttachmentOcrAvailable()).toBe(false)
    const host = await resolveAttachmentOcrHost()
    expect(host.kind).toBe('off')
    expect(host.snapshot.status).toBe('disabled')
  })

  it('throws DocumentStructureOcrProviderFailedError when an explicitly selected provider is unavailable', async () => {
    process.env[OCR_PROVIDER_ENV] = 'open-mercato/nonexistent'
    process.env.OPENAI_API_KEY = 'sk-must-not-fallback'

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-ocr-host-test-'))
    try {
      const filePath = path.join(dir, 'page.png')
      fs.writeFileSync(filePath, CONFORMANCE_SAMPLE_PNG)
      const engine = createOcrStructureEngine()
      await expect(engine.extract({ filePath, mimeType: 'image/png' })).rejects.toBeInstanceOf(
        DocumentStructureOcrProviderFailedError,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips OCR without invoking provider when partition OCR is revoked or storagePath changed before worker starts', async () => {
    const spy = jest.fn()
    registerStubProvider(spy)
    process.env[OCR_PROVIDER_ENV] = 'open-mercato/stub-local'

    const toLocalPath = jest.fn(async () => ({
      filePath: '/tmp/unused.png',
      cleanup: jest.fn(async () => undefined),
    }))
    const driver = { toLocalPath } as unknown as StorageDriver

    // Case 1: partition requiresOcr revoked to false
    const attachment1 = {
      id: 'att-1',
      partitionCode: 'docs',
      storagePath: 'docs/a.png',
      content: 'existing content',
    }
    const emRevoked = {
      findOne: jest.fn(async (entity: { name?: string }) => {
        if (entity?.name === 'AttachmentPartition') return { code: 'docs', requiresOcr: false }
        return attachment1
      }),
      persist: jest.fn(),
      flush: jest.fn(),
    } as unknown as EntityManager

    await processAttachmentOcr(
      emRevoked,
      {
        attachmentId: 'att-1',
        storagePath: 'docs/a.png',
        mimeType: 'image/png',
        partitionCode: 'docs',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      driver,
    )
    expect(spy).not.toHaveBeenCalled()
    expect(toLocalPath).not.toHaveBeenCalled()
    expect(attachment1.content).toBe('existing content')

    // Case 2: storagePath changed (stale job)
    const attachment2 = {
      id: 'att-2',
      partitionCode: 'docs',
      storagePath: 'docs/replaced.png',
      content: 'prior good content',
    }
    const emStale = {
      findOne: jest.fn(async (entity: { name?: string }) => {
        if (entity?.name === 'AttachmentPartition') return { code: 'docs', requiresOcr: true }
        return attachment2
      }),
      persist: jest.fn(),
      flush: jest.fn(),
    } as unknown as EntityManager

    await processAttachmentOcr(
      emStale,
      {
        attachmentId: 'att-2',
        storagePath: 'docs/old.png',
        mimeType: 'image/png',
        partitionCode: 'docs',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      driver,
    )
    expect(spy).not.toHaveBeenCalled()
    expect(toLocalPath).not.toHaveBeenCalled()
    expect(attachment2.content).toBe('prior good content')
  })
})
