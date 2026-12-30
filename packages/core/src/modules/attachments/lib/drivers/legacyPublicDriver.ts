import { promises as fs } from 'fs'
import type { Readable } from 'stream'
import { assertContainedRealPath, resolveContainedPath, resolveLegacyPublicRoot } from '../pathContainment'
import type { StorageDriver, StoreFilePayload, StoredFile, ReadFileResult } from './types'

export class LegacyPublicStorageDriver implements StorageDriver {
  readonly key = 'legacyPublic'

  store(_payload: StoreFilePayload): Promise<StoredFile> {
    throw new Error('legacy-public driver is read-only')
  }

  async readStream(_partitionCode: string, storagePath: string): Promise<Readable> {
    const absolutePath = this.resolveAbsolutePath(storagePath)
    await assertContainedRealPath(resolveLegacyPublicRoot(), absolutePath)
    const handle = await fs.open(absolutePath, 'r')
    return handle.createReadStream()
  }

  async read(_partitionCode: string, storagePath: string): Promise<ReadFileResult> {
    const absolutePath = this.resolveAbsolutePath(storagePath)
    await assertContainedRealPath(resolveLegacyPublicRoot(), absolutePath)
    const buffer = await fs.readFile(absolutePath)
    return { buffer }
  }

  async delete(_partitionCode: string, storagePath: string): Promise<void> {
    const absolutePath = this.resolveAbsolutePath(storagePath)
    try {
      await fs.unlink(absolutePath)
    } catch {
      // best-effort removal
    }
  }

  async deleteStrict(_partitionCode: string, storagePath: string): Promise<void> {
    await fs.rm(this.resolveAbsolutePath(storagePath), { force: true })
  }

  async toLocalPath(
    _partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    return {
      filePath: this.resolveAbsolutePath(storagePath),
      cleanup: async () => {},
    }
  }

  private resolveAbsolutePath(storagePath: string): string {
    return resolveContainedPath(process.cwd(), storagePath, resolveLegacyPublicRoot())
  }
}
