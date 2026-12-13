import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveAttachmentPartition } from './partitionScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Attachment } from '../data/entities'
import { resolveAttachmentOcrHost } from './ocrHost'
import type { StorageDriver } from './drivers/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveOcrMaxConcurrency, resolveOcrMaxWaitQueue } from './ocrLimits'
import { extractAttachmentContent } from './textExtraction'
import { stripNulCharacters } from './extractedText'
import { enqueueAttachmentOcr } from './ocrJobQueue'

const logger = createLogger('attachments').child({ component: 'ocr' })

export type OcrRequestedEvent = {
  attachmentId: string
  storagePath: string
  mimeType: string
  partitionCode: string
  organizationId: string | null
  tenantId: string | null
}

/**
 * Outcome of `requestOcrProcessing`: `queued` means durable background OCR on the
 * `attachments-ocr` queue (or, when that queue cannot accept the job, the in-process
 * scheduler); `inline_fallback` means the in-process wait queue was full and plain
 * text extraction ran inline instead.
 */
export type OcrProcessingDispatch = 'queued' | 'inline_fallback'

let activeOcrJobs = 0
const ocrWaitQueue: Array<() => void> = []
// Jobs scheduled with setImmediate that have not yet entered a slot or the wait queue.
let pendingOcrJobs = 0

/** Test-only: reset in-process OCR concurrency bookkeeping. */
export function resetOcrConcurrencyStateForTests(): void {
  activeOcrJobs = 0
  ocrWaitQueue.length = 0
  pendingOcrJobs = 0
}

/** Test-only: inspect in-process OCR concurrency counters. */
export function getOcrConcurrencyStateForTests(): { active: number; waiting: number } {
  return { active: activeOcrJobs, waiting: ocrWaitQueue.length }
}

export async function withOcrConcurrencySlot<T>(run: () => Promise<T>): Promise<T> {
  const maxConcurrency = resolveOcrMaxConcurrency()
  // Re-check after wake: multiple waiters can resume when one slot frees (barging).
  while (activeOcrJobs >= maxConcurrency) {
    await new Promise<void>((resolve) => {
      ocrWaitQueue.push(resolve)
    })
  }
  activeOcrJobs += 1
  try {
    return await run()
  } finally {
    activeOcrJobs -= 1
    const next = ocrWaitQueue.shift()
    if (next) next()
  }
}

export async function processAttachmentOcr(
  em: EntityManager,
  payload: OcrRequestedEvent,
  driver: StorageDriver,
): Promise<void> {
  const { attachmentId, storagePath, mimeType, partitionCode } = payload

  logger.info('Processing started', { attachmentId })
  const startTime = Date.now()

  const host = await resolveAttachmentOcrHost()
  if (host.kind === 'off') {
    logger.info('Document OCR disabled by deployment configuration, skipping OCR', { attachmentId })
    return
  }
  if (host.kind !== 'ready') {
    logger.warn('OCR provider unavailable, skipping OCR', {
      attachmentId,
      providerId: host.snapshot.providerId,
      reasonCode: host.snapshot.reasonCode,
    })
    return
  }

  const partition = await resolveAttachmentPartition(em, partitionCode, payload)
  if (partition && partition.requiresOcr === false) {
    logger.info('Partition OCR policy revoked before worker started; skipping OCR', {
      attachmentId,
      partitionCode,
    })
    return
  }

  const attachmentScopeFilter: Record<string, unknown> = { id: attachmentId }
  if (payload.tenantId) attachmentScopeFilter.tenantId = payload.tenantId
  if (payload.organizationId) attachmentScopeFilter.organizationId = payload.organizationId
  const decryptionScope = {
    tenantId: payload.tenantId ?? null,
    organizationId: payload.organizationId ?? null,
  }

  const preCheckAttachment = await findOneWithDecryption(
    em,
    Attachment,
    attachmentScopeFilter,
    undefined,
    decryptionScope,
  )
  if (!preCheckAttachment) {
    logger.info('Attachment not found before OCR started; skipping', { attachmentId })
    return
  }
  if (
    (preCheckAttachment.storagePath !== undefined && preCheckAttachment.storagePath !== storagePath)
    || (preCheckAttachment.partitionCode !== undefined && preCheckAttachment.partitionCode !== partitionCode)
  ) {
    logger.info('Attachment storage reference changed before OCR started; skipping stale job', {
      attachmentId,
      partitionCode,
    })
    return
  }

  const { filePath, cleanup } = await driver.toLocalPath(partitionCode, storagePath)
  try {
    const resolvedModel = host.processor.acceptsPartitionModelOverride
      ? (partition?.ocrModel ?? process.env.OCR_MODEL ?? 'gpt-4o')
      : undefined

    const result = await host.processor.processFile({
      filePath,
      mimeType,
      model: resolvedModel,
    })

    if (!result) {
      logger.info('No content extracted', { attachmentId })
      return
    }

    // Re-check policy and source identity before committing extracted text (fences stale late writes)
    const latestPartition = await resolveAttachmentPartition(em, partitionCode, payload)
    if (latestPartition && latestPartition.requiresOcr === false) {
      logger.info('Partition OCR policy revoked before commit; discarding OCR output', {
        attachmentId,
        partitionCode,
      })
      return
    }

    const attachment = await findOneWithDecryption(
      em,
      Attachment,
      attachmentScopeFilter,
      undefined,
      decryptionScope,
    )
    if (!attachment) {
      logger.error('Attachment not found', { attachmentId })
      return
    }
    if (
      (attachment.storagePath !== undefined && attachment.storagePath !== storagePath)
      || (attachment.partitionCode !== undefined && attachment.partitionCode !== partitionCode)
    ) {
      logger.info('Attachment storage reference changed before commit; discarding stale OCR output', {
        attachmentId,
        partitionCode,
      })
      return
    }

    attachment.content = stripNulCharacters(result.content)
    await em.persist(attachment).flush()

    logger.info('Processing completed', {
      attachmentId,
      providerId: host.provenance.providerId,
      pageCount: result.pageCount,
      contentLength: result.content.length,
      timeMs: result.processingTimeMs,
      totalTimeMs: Date.now() - startTime,
    })
  } catch (error) {
    logger.error('Processing failed', { attachmentId, providerId: host.provenance.providerId, err: error })
  } finally {
    await cleanup().catch((cleanupError) => {
      logger.warn('Temp file cleanup failed', { err: cleanupError })
    })
  }
}

/**
 * When the in-process OCR wait queue is full, extract plain text/PDF/DOCX content
 * inline (no LLM) so `attachment.content` is not left NULL forever.
 */
async function persistInlineTextExtractionFallback(
  em: EntityManager,
  payload: OcrRequestedEvent,
  driver: StorageDriver,
): Promise<void> {
  const { attachmentId, storagePath, mimeType, partitionCode } = payload
  const { filePath, cleanup } = await driver.toLocalPath(partitionCode, storagePath)
  try {
    const content = await extractAttachmentContent({ filePath, mimeType })
    if (!content) {
      logger.info('OCR wait queue full; inline extraction produced no content', { attachmentId })
      return
    }
    const fallbackFilter: Record<string, unknown> = { id: attachmentId }
    if (payload.tenantId) fallbackFilter.tenantId = payload.tenantId
    if (payload.organizationId) fallbackFilter.organizationId = payload.organizationId
    const row = await findOneWithDecryption(
      em,
      Attachment,
      fallbackFilter,
      undefined,
      { tenantId: payload.tenantId ?? null, organizationId: payload.organizationId ?? null },
    )
    if (!row) {
      logger.error('Attachment not found during OCR overflow fallback', { attachmentId })
      return
    }
    row.content = content
    await em.persist(row).flush()
    logger.info('OCR wait queue full; stored inline text extraction', {
      attachmentId,
      contentLength: content.length,
    })
  } catch (error) {
    logger.error('OCR wait queue overflow inline extraction failed', { attachmentId, err: error })
  } finally {
    await cleanup().catch((cleanupError) => {
      logger.warn('Temp file cleanup failed after OCR overflow fallback', { err: cleanupError })
    })
  }
}

export async function requestOcrProcessing(
  em: EntityManager,
  attachment: Attachment,
  driver: StorageDriver,
  storagePath: string,
): Promise<OcrProcessingDispatch> {
  const payload: OcrRequestedEvent = {
    attachmentId: attachment.id,
    storagePath,
    mimeType: attachment.mimeType,
    partitionCode: attachment.partitionCode,
    organizationId: attachment.organizationId ?? null,
    tenantId: attachment.tenantId ?? null,
  }

  if (typeof (em as { fork?: unknown })?.fork !== 'function') {
    throw new Error(
      '[internal] attachments OCR background processing requires an EntityManager that exposes fork(); ' +
        'reusing the request-scoped EntityManager in the async worker would race with later request mutations.',
    )
  }

  try {
    await enqueueAttachmentOcr({
      attachmentId: attachment.id,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
    return 'queued'
  } catch (error) {
    logger.warn('Durable OCR queue unavailable; scheduling OCR in-process', {
      attachmentId: attachment.id,
      err: error,
    })
  }

  const workerEm = em.fork()

  const maxWaitQueue = resolveOcrMaxWaitQueue()
  const freeOcrSlots = Math.max(0, resolveOcrMaxConcurrency() - activeOcrJobs)
  const pendingWaiters = Math.max(0, pendingOcrJobs - freeOcrSlots)
  if (ocrWaitQueue.length + pendingWaiters >= maxWaitQueue) {
    logger.warn('OCR wait queue full; falling back to inline text extraction', {
      attachmentId: attachment.id,
      waiting: ocrWaitQueue.length,
      pending: pendingOcrJobs,
      pendingWaiters,
      maxWaitQueue,
    })
    await persistInlineTextExtractionFallback(workerEm, payload, driver)
    return 'inline_fallback'
  }

  pendingOcrJobs += 1
  setImmediate(() => {
    pendingOcrJobs -= 1
    withOcrConcurrencySlot(() => processAttachmentOcr(workerEm, payload, driver)).catch((error) => {
      logger.error('Background processing error', { err: error })
    })
  })
  return 'queued'
}
