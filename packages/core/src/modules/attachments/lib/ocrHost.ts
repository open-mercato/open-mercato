import fs from 'node:fs/promises'
import path from 'node:path'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_OCR_MAX_OUTPUT_CHARS,
  DEFAULT_OCR_PROVIDER_ID,
  getOcrDeploymentSnapshot,
  normalizeOcrMediaType,
  OcrProviderError,
  resolveManagedOcrProvider,
  type OcrDeploymentSnapshot,
  type OcrProviderEnv,
  type OcrProviderInstance,
  type OcrProviderProvenance,
} from '@open-mercato/shared/lib/ocr/provider'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOcrPageTimeoutMs } from './ocrLimits'
import {
  getImageMediaType,
  OcrService,
  type OcrImageBufferInput,
  type OcrInput,
  type OcrResult,
} from './ocrService'

const logger = createLogger('attachments').child({ component: 'ocr-host' })

const OCR_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tiff']

export type AttachmentOcrImageBufferInput = OcrImageBufferInput & {
  signal?: AbortSignal
}

export type AttachmentOcrProcessor = {
  readonly available: boolean
  readonly provenance: OcrProviderProvenance
  readonly acceptsPartitionModelOverride: boolean
  processImageBuffer(input: AttachmentOcrImageBufferInput): Promise<string>
  processImage(input: OcrInput & { signal?: AbortSignal }): Promise<OcrResult>
  processPdf(input: OcrInput & { signal?: AbortSignal }): Promise<OcrResult>
  processFile(input: OcrInput & { signal?: AbortSignal }): Promise<OcrResult | null>
}

export type ResolvedAttachmentOcrHost =
  | {
      kind: 'off'
      available: false
      isExplicitSelection: true
      snapshot: OcrDeploymentSnapshot
    }
  | {
      kind: 'ready'
      available: true
      mode: 'default' | 'explicit'
      isExplicitSelection: boolean
      provenance: OcrProviderProvenance
      processor: AttachmentOcrProcessor
      snapshot: OcrDeploymentSnapshot
    }
  | {
      kind: 'unavailable'
      available: false
      mode: 'default' | 'explicit'
      isExplicitSelection: boolean
      error: OcrProviderError
      snapshot: OcrDeploymentSnapshot
    }

function isImageInput(mimeType: string | null, filePath?: string): boolean {
  const normalized = (mimeType || '').toLowerCase()
  if (normalized.startsWith('image/')) return true
  if (filePath) {
    return OCR_IMAGE_EXTENSIONS.includes(path.extname(filePath).toLowerCase())
  }
  return false
}

function isPdfInput(mimeType: string | null, filePath?: string): boolean {
  const normalized = (mimeType || '').toLowerCase()
  if (normalized === 'application/pdf') return true
  if (filePath) {
    return path.extname(filePath).toLowerCase() === '.pdf'
  }
  return false
}

function resolveMaxOutputChars(): number {
  const raw = Number(process.env.OM_ATTACHMENT_OCR_MAX_OUTPUT_CHARS)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return DEFAULT_OCR_MAX_OUTPUT_CHARS
}

function createBoundedSignal(parentSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(resolveOcrPageTimeoutMs())
  if (!parentSignal) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parentSignal, timeoutSignal])
  }
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parentSignal.reason)
  const onTimeoutAbort = () => controller.abort(timeoutSignal.reason)
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason)
    return controller.signal
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true })
  timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true })
  return controller.signal
}

function wrapProviderInstance(
  instance: OcrProviderInstance,
  provenance: OcrProviderProvenance,
): AttachmentOcrProcessor {
  const maxOutputChars = resolveMaxOutputChars()

  const processImageBuffer = async (input: AttachmentOcrImageBufferInput): Promise<string> => {
    const signal = createBoundedSignal(input.signal)
    const modelOverride = instance.acceptsPartitionModelOverride ? input.model : undefined
    const result = await instance.recognizePage({
      image: input.imageBuffer,
      mediaType: normalizeOcrMediaType(input.mediaType ?? 'image/png'),
      signal,
      maxOutputChars,
      ...(modelOverride ? { modelOverride } : {}),
    })
    return result.text
  }

  const processImage = async (input: OcrInput & { signal?: AbortSignal }): Promise<OcrResult> => {
    const startTime = Date.now()
    const imageBuffer = await fs.readFile(input.filePath)
    const content = await processImageBuffer({
      imageBuffer,
      mediaType: getImageMediaType(input.mimeType, input.filePath),
      model: input.model,
      signal: input.signal,
    })
    return {
      content,
      processingTimeMs: Date.now() - startTime,
    }
  }

  const processPdf = async (input: OcrInput & { signal?: AbortSignal }): Promise<OcrResult> => {
    const startTime = Date.now()
    const { preparePdfPagesForOcr } = await import('./pdfProcessing')
    const preparedPdf = input.signal
      ? await preparePdfPagesForOcr(input.filePath, { expansionBudget: { signal: input.signal } })
      : await preparePdfPagesForOcr(input.filePath)
    if (preparedPdf.pageCount === 0) {
      return { content: '', pageCount: 0, processingTimeMs: Date.now() - startTime }
    }
    const pageContents: string[] = []
    for (const page of preparedPdf.pages) {
      if (input.signal?.aborted) break
      try {
        let pageContent = page.extractedText
        if (!pageContent && page.imageBuffer) {
          pageContent = await processImageBuffer({
            imageBuffer: page.imageBuffer,
            mediaType: 'image/png',
            model: input.model,
            signal: input.signal,
          })
        }
        if (pageContent) {
          if (preparedPdf.pageCount > 1) {
            pageContents.push(`--- Page ${page.pageNumber} ---\n\n${pageContent}`)
          } else {
            pageContents.push(pageContent)
          }
        }
      } catch {
        const error = new Error('[internal] Failed to process PDF page via managed OCR provider')
        const attributes = { providerId: provenance.providerId, pageNumber: page.pageNumber }
        logger.error('Failed to process PDF page via managed OCR provider', attributes)
        getTelemetryRuntime()?.reportError(error, {
          module: 'attachments',
          code: 'attachments.ocr_page_failed',
          attributes,
        })
      }
    }
    return {
      content: pageContents.join('\n\n'),
      pageCount: preparedPdf.pageCount,
      processingTimeMs: Date.now() - startTime,
    }
  }

  const processFile = async (input: OcrInput & { signal?: AbortSignal }): Promise<OcrResult | null> => {
    if (isPdfInput(input.mimeType, input.filePath)) {
      return processPdf(input)
    }
    if (isImageInput(input.mimeType, input.filePath)) {
      return processImage(input)
    }
    return null
  }

  return {
    available: true,
    provenance,
    acceptsPartitionModelOverride: instance.acceptsPartitionModelOverride,
    processImageBuffer,
    processImage,
    processPdf,
    processFile,
  }
}

function wrapLegacyOcrService(service: OcrService): AttachmentOcrProcessor {
  const provenance: OcrProviderProvenance = {
    providerId: DEFAULT_OCR_PROVIDER_ID,
    packageVersion: null,
  }
  return {
    available: service.available,
    provenance,
    acceptsPartitionModelOverride: true,
    processImageBuffer: (input) => service.processImageBuffer(input),
    processImage: (input) => service.processImage(input),
    processPdf: (input) => service.processPdf(input),
    processFile: (input) => service.processFile(input),
  }
}

/**
 * Single host facade for all attachment & first-party agent OCR call sites.
 *
 * - `OM_DOCUMENT_OCR_PROVIDER=off`: disabled; never initializes any provider.
 * - `OM_DOCUMENT_OCR_PROVIDER=<id>`: resolves strictly that registered package; never falls back to OpenAI.
 * - Unset: uses registered `@open-mercato/ocr-provider-openai`, falling back to legacy `OcrService`
 *   only when no `src/providers/ocr.ts` manifest is loaded (100% BC for legacy tests & standalone apps).
 */
export async function resolveAttachmentOcrHost(
  env: OcrProviderEnv = process.env,
): Promise<ResolvedAttachmentOcrHost> {
  const resolved = await resolveManagedOcrProvider(env)
  if (resolved.kind === 'off') {
    return {
      kind: 'off',
      available: false,
      isExplicitSelection: true,
      snapshot: resolved.snapshot,
    }
  }
  if (resolved.kind === 'provider') {
    return {
      kind: 'ready',
      available: true,
      mode: resolved.mode,
      isExplicitSelection: resolved.mode === 'explicit',
      provenance: resolved.provenance,
      processor: wrapProviderInstance(resolved.instance, resolved.provenance),
      snapshot: resolved.snapshot,
    }
  }

  // Legacy 100% BC fallback ONLY when selector is unset AND no default registration was loaded
  if (resolved.mode === 'default' && resolved.error.code === 'not_registered') {
    const legacyService = new OcrService()
    if (legacyService.available) {
      const snapshot: OcrDeploymentSnapshot = {
        mode: 'default',
        status: 'ready',
        providerId: DEFAULT_OCR_PROVIDER_ID,
        label: 'OpenAI Vision',
        packageName: null,
        packageVersion: null,
        processingLocation: 'external',
        acceptsPartitionModelOverride: true,
        reasonCode: null,
      }
      return {
        kind: 'ready',
        available: true,
        mode: 'default',
        isExplicitSelection: false,
        provenance: { providerId: DEFAULT_OCR_PROVIDER_ID, packageVersion: null },
        processor: wrapLegacyOcrService(legacyService),
        snapshot,
      }
    }
  }

  return {
    kind: 'unavailable',
    available: false,
    mode: resolved.mode,
    isExplicitSelection: resolved.mode === 'explicit',
    error: resolved.error,
    snapshot: resolved.snapshot,
  }
}

export async function isAttachmentOcrAvailable(env: OcrProviderEnv = process.env): Promise<boolean> {
  const host = await resolveAttachmentOcrHost(env)
  return host.available
}

export async function getAttachmentOcrDeploymentSnapshot(
  env: OcrProviderEnv = process.env,
): Promise<OcrDeploymentSnapshot> {
  return getOcrDeploymentSnapshot(env)
}
