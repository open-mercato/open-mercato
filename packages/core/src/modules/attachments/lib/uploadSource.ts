import { createReadStream, promises as fs } from 'fs'
import { Transform } from 'stream'
import type { StorageDriver, StoreFilePayload, StoredFile } from './drivers/types'

/** Bytes the MIME and active-content sniffers read (`security.ts`). */
export const UPLOAD_SNIFF_BYTES = 512

/**
 * What an upload stores: bytes in memory, or a file on local disk that is
 * streamed to the storage driver (large system-generated files, such as report
 * exports, never need to be loaded whole). Exactly one of the two.
 */
export type AttachmentUploadSourceInput = {
  buffer?: Buffer
  sourcePath?: string
}

export type ResolvedUploadSource = {
  size: number
  /** The first `UPLOAD_SNIFF_BYTES` (or the whole buffer): enough for every content check. */
  head: Buffer
  buffer: Buffer | null
  sourcePath: string | null
}

export class UploadSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UploadSourceError'
  }
}

export async function resolveUploadSource(input: AttachmentUploadSourceInput): Promise<ResolvedUploadSource> {
  if (input.buffer && input.sourcePath) throw new UploadSourceError('Pass either buffer or sourcePath, not both')
  if (input.buffer) return { size: input.buffer.length, head: input.buffer, buffer: input.buffer, sourcePath: null }
  if (!input.sourcePath) throw new UploadSourceError('An upload needs a buffer or a sourcePath')
  const handle = await fs.open(input.sourcePath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new UploadSourceError('sourcePath is not a regular file')
    const head = Buffer.alloc(Math.min(stat.size, UPLOAD_SNIFF_BYTES))
    if (head.length > 0) await handle.read(head, 0, head.length, 0)
    return { size: stat.size, head, buffer: null, sourcePath: input.sourcePath }
  } finally {
    await handle.close()
  }
}

/**
 * Store a resolved source with the driver. A file source is streamed when the
 * driver implements `storeStream`; a driver without it gets the file read once
 * into memory. Either way the stored byte count must match the size the quota
 * was reserved for, or the stored copy is removed and the upload fails.
 */
export async function storeUploadSource(
  driver: StorageDriver,
  payload: Omit<StoreFilePayload, 'buffer'>,
  source: ResolvedUploadSource,
): Promise<StoredFile> {
  if (source.buffer) return driver.store({ ...payload, buffer: source.buffer })
  if (!source.sourcePath) throw new UploadSourceError('Resolved upload source has no content')
  if (typeof driver.storeStream === 'function') {
    let streamedBytes = 0
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        streamedBytes += chunk.length
        callback(null, chunk)
      },
    })
    const stream = createReadStream(source.sourcePath).pipe(counter)
    const stored = await driver.storeStream({ ...payload, stream })
    if (streamedBytes !== source.size) {
      await driver.delete(payload.partitionCode, stored.storagePath)
      throw new UploadSourceError('The source file changed during upload')
    }
    return stored
  }
  const buffer = await fs.readFile(source.sourcePath)
  if (buffer.length !== source.size) throw new UploadSourceError('The source file changed during upload')
  return driver.store({ ...payload, buffer })
}
