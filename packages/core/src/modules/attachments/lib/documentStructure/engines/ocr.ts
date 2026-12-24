import { promises as fs } from 'node:fs'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveMaxOcrPages } from '../../ocrLimits'
import type { OcrImageBufferInput } from '../../ocrService'
import type { PdfOcrPreparationResult, PreparePdfPagesForOcrOptions } from '../../pdfProcessing'
import type {
  DocumentBlock,
  DocumentEngineResult,
  DocumentOcrMode,
  DocumentStructureEngine,
  DocumentStructureEngineInput,
  DocumentStructureEngineName,
} from '../types'
import {
  DocumentStructureFileTooLargeError,
  throwIfDocumentStructureAborted,
  normalizeExtension,
  normalizeMimeType,
  normalizeTextDocument,
  parseMarkdownBlocks,
  resolveMaxDocumentStructureBytes,
} from './text'

const OCR_ENGINE_VERSION = 1
const PDF_RENDER_MEDIA_TYPE = 'image/png'
const OCR_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff'])
const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
}

const logger = createLogger('attachments').child({ component: 'document-structure-ocr' })

export type OcrPageProcessor = {
  readonly available: boolean
  readonly provenance?: { providerId: string; packageVersion: string | null }
  processImageBuffer(input: OcrImageBufferInput & { signal?: AbortSignal }): Promise<string>
}

export type OcrPdfPagePreparer = (
  filePath: string,
  options: PreparePdfPagesForOcrOptions,
) => Promise<PdfOcrPreparationResult>

export type OcrSlotRunner = <T>(run: () => Promise<T>) => Promise<T>

export type OcrStructureOptions = {
  ocrService?: () => OcrPageProcessor | null
  preparePdfPages?: OcrPdfPagePreparer
  runInSlot?: OcrSlotRunner
  maxPages?: () => number
  maxBytes?: () => number
}

export type ApplyOcrFallbackInput = {
  filePath: string
  result: DocumentEngineResult
  ocr?: DocumentOcrMode
  ocrModel?: string | null
  signal?: AbortSignal
}

export type OcrFallbackOutcome = {
  result: DocumentEngineResult
  engine: DocumentStructureEngineName
  ocrPages: number[]
  cappedPages: number[]
  failedPages: number[]
  ocrSkipped: boolean
  ocrProviderUnavailable?: boolean
  ocrProvenance?: {
    providerId: string
    packageVersion: string | null
    attemptedPages: number
    succeededPages: number
  }
}

export class DocumentStructureOcrUnavailableError extends Error {
  readonly code = 'no_text_layer_ocr_disabled'

  constructor() {
    super('[internal] document structure input requires OCR, which is disabled or unavailable')
    this.name = 'DocumentStructureOcrUnavailableError'
  }
}

export class DocumentStructureOcrProviderFailedError extends Error {
  readonly code = 'ocr_provider_unavailable'

  constructor(message = '[internal] configured OCR provider is unavailable') {
    super(message)
    this.name = 'DocumentStructureOcrProviderFailedError'
  }
}

export function resolveEffectiveOcrMode(requested: DocumentOcrMode | undefined, partitionRequiresOcr: boolean): DocumentOcrMode {
  if (!partitionRequiresOcr) return 'never'
  return requested ?? 'auto'
}

type ResolvedOcrProcessor =
  | { kind: 'ready'; processor: OcrPageProcessor }
  | { kind: 'disabled' }
  | { kind: 'explicit_unavailable' }

async function resolveDefaultOcrProcessor(): Promise<ResolvedOcrProcessor> {
  const { resolveAttachmentOcrHost } = await import('../../ocrHost')
  const host = await resolveAttachmentOcrHost()
  if (host.kind === 'ready') return { kind: 'ready', processor: host.processor }
  if (host.kind === 'unavailable' && host.isExplicitSelection) {
    return { kind: 'explicit_unavailable' }
  }
  return { kind: 'disabled' }
}

const defaultPreparePdfPages: OcrPdfPagePreparer = async (filePath, options) => {
  const { preparePdfPagesForOcr } = await import('../../pdfProcessing')
  return preparePdfPagesForOcr(filePath, options)
}

const defaultRunInSlot: OcrSlotRunner = async (run) => {
  const { withOcrConcurrencySlot } = await import('../../ocrQueue')
  return withOcrConcurrencySlot(run)
}

function sortedUnique(pages: readonly number[]): number[] {
  return [...new Set(pages)].sort((left, right) => left - right)
}

export function ocrTextToBlocks(text: string, page: number | null): DocumentBlock[] {
  return parseMarkdownBlocks(normalizeTextDocument(text)).map((block) => ({ ...block, page, source: 'ocr' }))
}

export function mergeOcrBlocksByPage(
  blocks: readonly DocumentBlock[],
  ocrBlocksByPage: ReadonlyMap<number, DocumentBlock[]>,
): DocumentBlock[] {
  const pendingPages = sortedUnique([...ocrBlocksByPage.keys()])
  const merged: DocumentBlock[] = []
  const flushUpTo = (page: number | null) => {
    while (pendingPages.length > 0 && (page === null || pendingPages[0] <= page)) {
      const pendingPage = pendingPages.shift() ?? 0
      merged.push(...(ocrBlocksByPage.get(pendingPage) ?? []))
    }
  }
  for (const block of blocks) {
    if (block.page !== null) {
      flushUpTo(block.page)
      if (ocrBlocksByPage.has(block.page)) continue
    }
    merged.push(block)
  }
  flushUpTo(null)
  return merged
}

function resolveCandidatePages(result: DocumentEngineResult, mode: DocumentOcrMode): number[] {
  if (mode === 'force') {
    return Array.from({ length: result.pageCharCounts.length }, (_value, index) => index + 1)
  }
  return sortedUnique(result.unreadablePages)
}

function resolveMergedEngineName(blocks: readonly DocumentBlock[], ocrPageCount: number): DocumentStructureEngineName {
  if (ocrPageCount === 0) return 'pdf_layout'
  return blocks.every((block) => block.source === 'ocr') ? 'ocr' : 'mixed'
}

async function resolveOcrProcessor(options: OcrStructureOptions): Promise<ResolvedOcrProcessor> {
  if (options.ocrService) {
    const processor = options.ocrService()
    return processor && processor.available ? { kind: 'ready', processor } : { kind: 'disabled' }
  }
  return resolveDefaultOcrProcessor()
}

export async function applyOcrFallback(
  input: ApplyOcrFallbackInput,
  options: OcrStructureOptions = {},
): Promise<OcrFallbackOutcome> {
  const mode = input.ocr ?? 'auto'
  const candidates = resolveCandidatePages(input.result, mode)
  const unchanged: OcrFallbackOutcome = {
    result: input.result,
    engine: resolveMergedEngineName(input.result.blocks, input.result.ocrPageCount),
    ocrPages: [],
    cappedPages: [],
    failedPages: [],
    ocrSkipped: candidates.length > 0,
  }
  if (candidates.length === 0) return { ...unchanged, ocrSkipped: false }
  if (mode === 'never') return unchanged
  const resolved = await resolveOcrProcessor(options)
  if (resolved.kind === 'disabled') return unchanged
  if (resolved.kind === 'explicit_unavailable') {
    return { ...unchanged, ocrSkipped: false, ocrProviderUnavailable: true }
  }
  const processor = resolved.processor

  const maxPages = Math.max(0, Math.floor((options.maxPages ?? resolveMaxOcrPages)()))
  const selectedPages = candidates.slice(0, maxPages)
  const cappedPages = candidates.slice(maxPages)
  const runInSlot = options.runInSlot ?? defaultRunInSlot
  const resolvedMaxBytes = (options.maxBytes ?? resolveMaxDocumentStructureBytes)()
  const preparePdfPages: OcrPdfPagePreparer =
    options.preparePdfPages
    ?? ((filePath, prepareOptions) =>
      defaultPreparePdfPages(filePath, {
        maxBytes: resolvedMaxBytes,
        ...(input.signal ? { expansionBudget: { signal: input.signal } } : {}),
        ...prepareOptions,
      }))
  const model = input.ocrModel ?? undefined
  const ocrBlocksByPage = new Map<number, DocumentBlock[]>()
  const ocrPages: number[] = []
  const failedPages: number[] = []

  if (selectedPages.length > 0) {
    throwIfDocumentStructureAborted(input.signal)
    let prepared: PdfOcrPreparationResult | null = null
    try {
      prepared = await preparePdfPages(input.filePath, { pageNumbers: selectedPages, alwaysRender: true })
    } catch (error) {
      logger.warn('PDF rasterization for structure OCR failed', { pageCount: selectedPages.length, err: error })
    }
    const imagesByPage = new Map((prepared?.pages ?? []).map((page) => [page.pageNumber, page.imageBuffer]))
    for (const pageNumber of selectedPages) {
      const imageBuffer = imagesByPage.get(pageNumber) ?? null
      if (!imageBuffer) {
        failedPages.push(pageNumber)
        continue
      }
      throwIfDocumentStructureAborted(input.signal)
      try {
        const text = await runInSlot(() =>
          processor.processImageBuffer({ imageBuffer, mediaType: PDF_RENDER_MEDIA_TYPE, model, signal: input.signal }),
        )
        ocrPages.push(pageNumber)
        const pageBlocks = ocrTextToBlocks(text, pageNumber)
        if (pageBlocks.length > 0) ocrBlocksByPage.set(pageNumber, pageBlocks)
      } catch (error) {
        failedPages.push(pageNumber)
        logger.warn('Structure OCR failed for page', { pageNumber, err: error })
      }
    }
  }

  const resolvedPages = new Set(ocrPages)
  const blocks = mergeOcrBlocksByPage(input.result.blocks, ocrBlocksByPage)
  const ocrPageCount = input.result.ocrPageCount + ocrPages.length
  const attemptedPages = ocrPages.length + failedPages.length
  return {
    result: {
      ...input.result,
      blocks,
      ocrPageCount,
      unreadablePages: sortedUnique(input.result.unreadablePages).filter((page) => !resolvedPages.has(page)),
    },
    engine: resolveMergedEngineName(blocks, ocrPageCount),
    ocrPages,
    cappedPages,
    failedPages,
    ocrSkipped: false,
    ...(attemptedPages > 0 && processor.provenance
      ? {
          ocrProvenance: {
            providerId: processor.provenance.providerId,
            packageVersion: processor.provenance.packageVersion,
            attemptedPages,
            succeededPages: ocrPages.length,
          },
        }
      : {}),
  }
}

function resolveImageMediaType(mimeType: string, extension?: string | null): string {
  const normalizedMime = normalizeMimeType(mimeType)
  if (normalizedMime.startsWith('image/')) return normalizedMime
  const normalizedExtension = normalizeExtension(extension)
  return (normalizedExtension && EXTENSION_MEDIA_TYPES[normalizedExtension]) || PDF_RENDER_MEDIA_TYPE
}

export function isOcrImageInput(mimeType: string, extension?: string | null): boolean {
  const normalizedExtension = normalizeExtension(extension)
  if (normalizedExtension && OCR_IMAGE_EXTENSIONS.has(normalizedExtension)) return true
  const normalizedMime = normalizeMimeType(mimeType)
  if (!normalizedMime.startsWith('image/')) return false
  return OCR_IMAGE_EXTENSIONS.has(normalizedMime.slice('image/'.length).replace(/^x-/, ''))
}

export function createOcrStructureEngine(options: OcrStructureOptions = {}): DocumentStructureEngine {
  const resolveMaxBytes = options.maxBytes ?? resolveMaxDocumentStructureBytes
  return {
    id: 'ocr',
    version: OCR_ENGINE_VERSION,
    supports: isOcrImageInput,
    async extract(input: DocumentStructureEngineInput): Promise<DocumentEngineResult> {
      if (input.ocr === 'never') throw new DocumentStructureOcrUnavailableError()
      const maxBytes = resolveMaxBytes()
      const stats = await fs.stat(input.filePath)
      if (stats.size > maxBytes) throw new DocumentStructureFileTooLargeError(stats.size, maxBytes)
      const resolved = await resolveOcrProcessor(options)
      if (resolved.kind === 'disabled') throw new DocumentStructureOcrUnavailableError()
      if (resolved.kind === 'explicit_unavailable') throw new DocumentStructureOcrProviderFailedError()
      const processor = resolved.processor
      const imageBuffer = await fs.readFile(input.filePath)
      throwIfDocumentStructureAborted(input.signal)
      const runInSlot = options.runInSlot ?? defaultRunInSlot
      const baseResult: DocumentEngineResult = {
        blocks: [],
        pageCount: 1,
        pageCharCounts: [0],
        outline: [],
        ocrPageCount: 0,
        unreadablePages: [1],
      }
      try {
        const text = await runInSlot(() =>
          processor.processImageBuffer({
            imageBuffer,
            mediaType: resolveImageMediaType(input.mimeType, input.extension),
            model: input.ocrModel ?? undefined,
            signal: input.signal,
          }),
        )
        return { ...baseResult, blocks: ocrTextToBlocks(text, 1), ocrPageCount: 1, unreadablePages: [] }
      } catch (error) {
        logger.warn('Structure OCR failed for image', { err: error })
        return baseResult
      }
    },
  }
}

export const ocrStructureEngine: DocumentStructureEngine = createOcrStructureEngine()
