import { Readable } from 'node:stream'
import type { ReadFileStreamResult, StorageDriver } from './drivers/types'

/**
 * Opens a stored file as a stream. Uses the driver's `readStream` when it has
 * one (constant memory whatever the file size); otherwise reads the file with
 * `read` and streams the buffer, so every driver works.
 */
export async function readStoredFileStream(
  driver: StorageDriver,
  partitionCode: string,
  storagePath: string,
): Promise<ReadFileStreamResult> {
  if (driver.readStream) return { stream: await driver.readStream(partitionCode, storagePath) }
  const { buffer, contentType } = await driver.read(partitionCode, storagePath)
  return { stream: Readable.from([buffer]), size: buffer.length, contentType }
}
