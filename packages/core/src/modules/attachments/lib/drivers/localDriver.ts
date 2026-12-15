import { promises as fs, createWriteStream } from 'fs'
import path from 'path'
import type { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { randomUUID } from 'crypto'
import { resolvePartitionRoot } from '../storage'
import { resolveContainedPath } from '../pathContainment'
import type { PrepareFilePayload, StorageDriver, StoreFilePayload, StoreFileStreamPayload, StoredFile, ReadFileResult } from './types'

function sanitizeFileName(fileName: string): string {
  if (!fileName) return 'file'
  return fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function resolveOrgSegment(orgId: string | null | undefined): string {
  if (typeof orgId === 'string' && orgId.trim().length > 0) return `org_${orgId}`
  return 'org_shared'
}

function resolveTenantSegment(tenantId: string | null | undefined): string {
  if (typeof tenantId === 'string' && tenantId.trim().length > 0) return `tenant_${tenantId}`
  return 'tenant_shared'
}

async function assertContainedRealPath(root: string, candidatePath: string): Promise<void> {
  if (typeof fs.realpath !== 'function') return
  const resolvedRoot = path.resolve(root)
  let realRoot: string
  try {
    realRoot = await fs.realpath(resolvedRoot)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return
    throw error
  }

  let probe = path.resolve(candidatePath)
  while (probe !== resolvedRoot) {
    try {
      const realProbe = await fs.realpath(probe)
      const rel = path.relative(realRoot, realProbe)
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`Storage path escapes root via symlink: ${candidatePath}`)
      }
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        const parent = path.dirname(probe)
        if (parent === probe) return
        probe = parent
        continue
      }
      throw error
    }
  }
}

/**
 * Compatibility bridge for the extracted local filesystem storage driver.
 *
 * @deprecated Import `LocalStorageDriver` (or the default driver definition) from
 * `@open-mercato/storage-provider-local`, or resolve `storageProviderService` from DI
 * (`@open-mercato/shared/lib/storage/storage-service`) instead.
 * earliest-removal=0.13.0
 */
export class LocalStorageDriver implements StorageDriver {
  readonly key = 'local'

  prepareStoragePath(payload: PrepareFilePayload): string {
    const orgSegment = resolveOrgSegment(payload.orgId ?? null)
    const tenantSegment = resolveTenantSegment(payload.tenantId ?? null)
    const safeName = sanitizeFileName(payload.fileName || 'file')
    const uniqueSuffix = randomUUID().replace(/-/g, '').slice(0, 12)
    const storedName = `${Date.now()}_${uniqueSuffix}_${safeName}`
    return path.join(orgSegment, tenantSegment, storedName).replace(/\\/g, '/')
  }

  async store(payload: StoreFilePayload): Promise<StoredFile> {
    const root = resolvePartitionRoot(payload.partitionCode)
    const relativePath = payload.storagePath ?? this.prepareStoragePath(payload)
    const absolutePath = resolveContainedPath(root, relativePath)
    await assertContainedRealPath(root, absolutePath)
    await fs.mkdir(path.dirname(absolutePath), { recursive: true })
    await assertContainedRealPath(root, absolutePath)
    await fs.writeFile(absolutePath, payload.buffer, { flag: 'wx' })
    return {
      storagePath: relativePath.replace(/\\/g, '/'),
    }
  }

  async storeStream(payload: StoreFileStreamPayload): Promise<StoredFile> {
    const root = resolvePartitionRoot(payload.partitionCode)
    const relativePath = payload.storagePath ?? this.prepareStoragePath(payload)
    const absolutePath = resolveContainedPath(root, relativePath)
    await assertContainedRealPath(root, absolutePath)
    await fs.mkdir(path.dirname(absolutePath), { recursive: true })
    await assertContainedRealPath(root, absolutePath)
    const handle = await fs.open(absolutePath, 'wx')
    try {
      await pipeline(payload.stream, createWriteStream('', { fd: handle.fd, autoClose: false }))
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.rm(absolutePath, { force: true }).catch(() => undefined)
      throw error
    }
    await handle.close()
    return {
      storagePath: relativePath.replace(/\\/g, '/'),
    }
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    const root = resolvePartitionRoot(partitionCode)
    const absolutePath = this.resolveAbsolutePath(partitionCode, storagePath)
    await assertContainedRealPath(root, absolutePath)
    const handle = await fs.open(absolutePath, 'r')
    return handle.createReadStream()
  }

  async read(partitionCode: string, storagePath: string): Promise<ReadFileResult> {
    const root = resolvePartitionRoot(partitionCode)
    const absolutePath = this.resolveAbsolutePath(partitionCode, storagePath)
    await assertContainedRealPath(root, absolutePath)
    const buffer = await fs.readFile(absolutePath)
    return { buffer }
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    try {
      await this.deleteStrict(partitionCode, storagePath)
    } catch {
      // Backward-compatible best-effort removal.
    }
  }

  async deleteStrict(partitionCode: string, storagePath: string): Promise<void> {
    const root = resolvePartitionRoot(partitionCode)
    const absolutePath = this.resolveAbsolutePath(partitionCode, storagePath)
    await assertContainedRealPath(root, absolutePath)
    try {
      if (typeof fs.rm === 'function') await fs.rm(absolutePath, { force: true })
      else await fs.unlink(absolutePath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      const message = error instanceof Error ? error.message : ''
      if (code !== 'ENOENT' && !message.includes('ENOENT')) throw error
    }
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const root = resolvePartitionRoot(partitionCode)
    const filePath = this.resolveAbsolutePath(partitionCode, storagePath)
    await assertContainedRealPath(root, filePath)
    return {
      filePath,
      cleanup: async () => {
        // no-op: local path is the real file, do not delete
      },
    }
  }

  private resolveAbsolutePath(partitionCode: string, storagePath: string): string {
    const root = resolvePartitionRoot(partitionCode)
    return resolveContainedPath(root, storagePath)
  }
}
