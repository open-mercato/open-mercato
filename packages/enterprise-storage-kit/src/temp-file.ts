import { chmod, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { StorageDriverError, isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { sanitizeObjectFileName } from './key-scope'

export interface ToLocalPathFromStreamOptions {
  readonly baseTmpDir?: string
  readonly prefix?: string
  readonly signal?: AbortSignal
  readonly maxBytes?: number
}

export interface LocalTempFileResult {
  readonly filePath: string
  readonly cleanup: () => Promise<void>
}

/**
 * Streams bytes into a newly created `0700` temp directory and `0600` file,
 * guaranteeing atomic cleanup of the directory on any error and returning an
 * idempotent `cleanup()` callback.
 */
export async function toLocalPathFromStream(
  stream: Readable | AsyncIterable<Uint8Array>,
  fileNameHint?: string,
  options: ToLocalPathFromStreamOptions = {},
): Promise<LocalTempFileResult> {
  const baseDir = options.baseTmpDir ?? tmpdir()
  const rawPrefix = typeof options.prefix === 'string' ? options.prefix.trim() : ''
  const sanitizedPrefix = rawPrefix.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
  const dirPrefix =
    sanitizedPrefix.length > 0 && !/^_+$/.test(sanitizedPrefix) ? sanitizedPrefix : 'om-storage-'
  const safeName = sanitizeObjectFileName(fileNameHint ?? 'object.bin')
  const tempDir = await mkdtemp(join(baseDir, dirPrefix))

  let cleaned = false
  let pendingCleanup: Promise<void> | null = null
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    if (!pendingCleanup) {
      pendingCleanup = rm(tempDir, { recursive: true, force: true })
        .then(() => {
          cleaned = true
        })
        .finally(() => {
          pendingCleanup = null
        })
    }
    await pendingCleanup
  }

  try {
    await chmod(tempDir, 0o700)
    const filePath = join(tempDir, safeName)
    options.signal?.throwIfAborted()

    const handle = await open(filePath, 'wx', 0o600)
    let writtenBytes = 0
    try {
      for await (const rawChunk of stream) {
        options.signal?.throwIfAborted()
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        writtenBytes += chunk.byteLength
        if (options.maxBytes !== undefined && writtenBytes > options.maxBytes) {
          throw new StorageDriverError(
            'download_failed',
            `Stream exceeded maximum temp file size (${options.maxBytes} bytes).`,
          )
        }
        if (chunk.byteLength > 0) {
          await handle.writeFile(chunk)
        }
      }
      await handle.chmod(0o600)
    } finally {
      await handle.close()
    }

    return { filePath, cleanup }
  } catch (error) {
    await cleanup().catch(() => undefined)
    if (isStorageDriverError(error)) throw error
    const isAbort =
      options.signal?.aborted === true ||
      (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
    throw new StorageDriverError(
      isAbort ? 'timeout' : 'download_failed',
      'Failed to materialize storage stream into local temporary file.',
      { cause: error },
    )
  }
}
