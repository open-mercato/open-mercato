/**
 * Default local filesystem storage provider (`@open-mercato/storage-provider-local`).
 *
 * Implements Open Mercato Storage Driver Contract v1 (`open-mercato/local`, `driverKey: 'local'`).
 * Zero imports from `@open-mercato/core`, `@open-mercato/enterprise`, or cloud SDKs.
 */
import { randomUUID } from 'node:crypto'
import { constants as fsConstants, createWriteStream, promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  StorageDriverError,
  defineStorageDriver,
  findForbiddenStorageConfigSecretKeys,
  isStorageDriverError,
  type StorageCapabilities,
  type StorageDriverDefinition,
  type StorageDriverErrorCode,
  type StorageDriverInstance,
  type StorageSafeParseSchema,
} from '@open-mercato/shared/lib/storage/storage-driver'

export const STORAGE_LOCAL_ROOT_ENV_KEY = 'STORAGE_LOCAL_ROOT' as const
export const LEGACY_ATTACHMENTS_STORAGE_ROOT_ENV_KEY = 'ATTACHMENTS_STORAGE_ROOT' as const
export const LOCAL_STORAGE_PROVIDER_ID = 'open-mercato/local' as const
export const LOCAL_STORAGE_DRIVER_KEY = 'local' as const

export const LOCAL_STORAGE_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: false,
  listObjects: true,
  pendingUploadCleanup: true,
})

const PARTITION_ENV_PREFIX = 'ATTACHMENTS_PARTITION_'
const PARTITION_ENV_SUFFIX = '_ROOT'

function toEnvFragment(code: string): string {
  return code
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/(?:^_|_$)/g, '')
    .toUpperCase()
}

export function resolvePartitionEnvKey(code: string): string {
  const fragment = toEnvFragment(code)
  return `${PARTITION_ENV_PREFIX}${fragment}${PARTITION_ENV_SUFFIX}`
}

export interface ResolveLocalStorageRootOptions {
  readonly storageRoot?: string
  readonly env?: Record<string, string | undefined>
}

/**
 * Resolves the base directory that holds local storage partitions.
 * Precedence:
 * 1. Explicit `options.storageRoot`
 * 2. `STORAGE_LOCAL_ROOT`
 * 3. Legacy `ATTACHMENTS_STORAGE_ROOT`
 * 4. `<process.cwd()>/storage/attachments`
 *
 * Relative configured roots are rejected fail-closed so typos never create a silent second store.
 */
export function resolveStorageRoot(options: ResolveLocalStorageRootOptions = {}): string {
  const env = options.env ?? process.env
  const explicitRoot = typeof options.storageRoot === 'string' ? options.storageRoot.trim() : ''
  if (explicitRoot.length > 0) {
    if (!path.isAbsolute(explicitRoot)) {
      throw new StorageDriverError(
        'invalid_settings',
        `[internal] storageRoot must be an absolute path, received: ${explicitRoot}`,
      )
    }
    return path.resolve(explicitRoot)
  }

  const localEnvRoot = env[STORAGE_LOCAL_ROOT_ENV_KEY]?.trim()
  if (localEnvRoot && localEnvRoot.length > 0) {
    if (!path.isAbsolute(localEnvRoot)) {
      throw new StorageDriverError(
        'invalid_settings',
        `[internal] ${STORAGE_LOCAL_ROOT_ENV_KEY} must be an absolute path, received: ${localEnvRoot}`,
      )
    }
    return path.resolve(localEnvRoot)
  }

  const legacyEnvRoot = env[LEGACY_ATTACHMENTS_STORAGE_ROOT_ENV_KEY]?.trim()
  if (legacyEnvRoot && legacyEnvRoot.length > 0) {
    if (!path.isAbsolute(legacyEnvRoot)) {
      throw new StorageDriverError(
        'invalid_settings',
        `[internal] ${LEGACY_ATTACHMENTS_STORAGE_ROOT_ENV_KEY} must be an absolute path, received: ${legacyEnvRoot}`,
      )
    }
    return path.resolve(legacyEnvRoot)
  }

  return path.join(process.cwd(), 'storage', 'attachments')
}

function validatePartitionCode(code: string): string {
  const trimmed = typeof code === 'string' ? code.trim() : ''
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /[\u0000-\u001f]/.test(trimmed)
  ) {
    throw new StorageDriverError('path_traversal', '[internal] invalid storage partition code')
  }
  return trimmed
}

/**
 * Resolves the root directory for a specific partition/namespace code.
 * Supports per-partition `ATTACHMENTS_PARTITION_<UPPER_SNAKE_CODE>_ROOT` overrides,
 * falling back to `<resolveStorageRoot()>/<code>`.
 */
export function resolvePartitionRoot(
  code: string,
  options: ResolveLocalStorageRootOptions = {},
): string {
  const safeCode = validatePartitionCode(code)
  const env = options.env ?? process.env
  const envKey = resolvePartitionEnvKey(safeCode)
  const envPath = env[envKey]
  if (envPath && envPath.trim().length > 0) {
    return path.resolve(envPath.trim())
  }
  const baseRoot = resolveStorageRoot(options)
  const candidate = path.resolve(baseRoot, safeCode)
  const rel = path.relative(baseRoot, candidate)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new StorageDriverError('path_traversal', '[internal] storage partition escapes root directory')
  }
  return candidate
}

/**
 * Strictly resolves a relative storage path against `joinRoot` and asserts the
 * result stays strictly inside `containmentRoot` (defaults to `joinRoot`).
 * Rejects traversal segments (`..`, `.`), null/control characters, empty paths,
 * and containment escapes with `StorageDriverError('path_traversal')`.
 */
export function resolveContainedPath(
  joinRoot: string,
  storagePath: string,
  containmentRoot?: string,
): string {
  if (typeof storagePath !== 'string' || /[\u0000-\u001f]/.test(storagePath)) {
    throw new StorageDriverError('path_traversal', '[internal] storage path contains invalid characters')
  }
  const stripped = storagePath.replace(/^[\\/]+/, '')
  if (stripped.length === 0) {
    throw new StorageDriverError('path_traversal', '[internal] storage path cannot be empty')
  }
  const rawSegments = stripped.split(/[\\/]+/)
  const segments: string[] = []
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') {
      throw new StorageDriverError(
        'path_traversal',
        '[internal] storage path contains disallowed traversal segment',
      )
    }
    if (segment.length > 0) {
      segments.push(segment)
    }
  }
  if (segments.length === 0) {
    throw new StorageDriverError('path_traversal', '[internal] storage path cannot be empty')
  }
  const base = path.resolve(joinRoot)
  const boundary = path.resolve(containmentRoot ?? joinRoot)
  const candidate = path.resolve(base, ...segments)
  const relativeToBoundary = path.relative(boundary, candidate)
  if (
    relativeToBoundary.length === 0 ||
    relativeToBoundary.startsWith('..') ||
    path.isAbsolute(relativeToBoundary)
  ) {
    throw new StorageDriverError(
      'path_traversal',
      '[internal] storage path escapes its containment root',
    )
  }
  return candidate
}

function sanitizeFileName(fileName: string): string {
  if (!fileName) return 'file'
  return fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function assertSafeScopeSegment(value: string, label: string): string {
  if (value.includes('/') || value.includes('\\') || value.includes('..') || /[\u0000-\u001f]/.test(value)) {
    throw new StorageDriverError('path_traversal', `[internal] invalid ${label} segment`)
  }
  return value
}

function resolveOrgSegment(orgId: string | null | undefined): string {
  if (typeof orgId === 'string' && orgId.trim().length > 0) {
    return `org_${assertSafeScopeSegment(orgId.trim(), 'orgId')}`
  }
  return 'org_shared'
}

function resolveTenantSegment(tenantId: string | null | undefined): string {
  if (typeof tenantId === 'string' && tenantId.trim().length > 0) {
    return `tenant_${assertSafeScopeSegment(tenantId.trim(), 'tenantId')}`
  }
  return 'tenant_shared'
}

function normalizeReturnPath(storagePath: string): string {
  return storagePath.replace(/\\/g, '/').replace(/^\/+/, '')
}

function getErrnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : undefined
}

function attachErrnoMetadata(target: StorageDriverError, original: unknown): StorageDriverError {
  if (original && typeof original === 'object') {
    const err = original as NodeJS.ErrnoException
    if (typeof err.errno === 'number') {
      Object.defineProperty(target, 'errno', {
        value: err.errno,
        enumerable: false,
        configurable: true,
      })
    }
    if (typeof err.syscall === 'string') {
      Object.defineProperty(target, 'syscall', {
        value: err.syscall,
        enumerable: false,
        configurable: true,
      })
    }
    if (typeof err.code === 'string') {
      Object.defineProperty(target, 'originalCode', {
        value: err.code,
        enumerable: false,
        configurable: true,
      })
    }
  }
  return target
}

function mapLocalWriteError(error: unknown, storagePath: string): StorageDriverError {
  if (isStorageDriverError(error)) return error
  const code = getErrnoCode(error)
  if (code === 'EEXIST') {
    return attachErrnoMetadata(
      new StorageDriverError('object_already_exists', `Storage object already exists: ${storagePath}`, {
        cause: error,
      }),
      error,
    )
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return attachErrnoMetadata(
      new StorageDriverError('permission_denied', `Permission denied writing storage object: ${storagePath}`, {
        cause: error,
      }),
      error,
    )
  }
  return attachErrnoMetadata(
    new StorageDriverError('upload_failed', `Failed to store local object: ${storagePath}`, {
      cause: error,
    }),
    error,
  )
}

function mapLocalReadError(error: unknown, storagePath: string): StorageDriverError {
  if (isStorageDriverError(error)) return error
  const code = getErrnoCode(error)
  if (code === 'ENOENT') {
    return attachErrnoMetadata(
      new StorageDriverError('object_not_found', `Storage object not found: ${storagePath}`, {
        cause: error,
      }),
      error,
    )
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return attachErrnoMetadata(
      new StorageDriverError('permission_denied', `Permission denied reading storage object: ${storagePath}`, {
        cause: error,
      }),
      error,
    )
  }
  return attachErrnoMetadata(
    new StorageDriverError('download_failed', `Failed to read local object: ${storagePath}`, {
      cause: error,
    }),
    error,
  )
}

function mapLocalDeleteError(error: unknown, storagePath: string): StorageDriverError {
  if (isStorageDriverError(error)) return error
  const code = getErrnoCode(error)
  if (code === 'EACCES' || code === 'EPERM') {
    return attachErrnoMetadata(
      new StorageDriverError('permission_denied', `Permission denied deleting storage object: ${storagePath}`, {
        cause: error,
      }),
      error,
    )
  }
  return attachErrnoMetadata(
    new StorageDriverError('delete_failed', `Failed to delete local object: ${storagePath}`, {
      cause: error,
    }),
    error,
  )
}

function validateListPrefix(prefix: string): string {
  if (typeof prefix !== 'string' || /[\u0000-\u001f]/.test(prefix)) {
    throw new StorageDriverError('path_traversal', '[internal] invalid storage list prefix')
  }
  const normalized = prefix.replace(/\\/g, '/')
  if (normalized.startsWith('/')) {
    throw new StorageDriverError('path_traversal', '[internal] list prefix cannot start with a slash')
  }
  if (normalized.length > 0) {
    const segments = normalized.split('/')
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new StorageDriverError('path_traversal', '[internal] list prefix contains traversal segment')
      }
    }
  }
  return normalized
}

function decodeContinuationToken(token: string | undefined): string | null {
  if (!token || token.trim().length === 0) return null
  try {
    return Buffer.from(token.trim(), 'base64url').toString('utf8')
  } catch {
    return null
  }
}

function encodeContinuationToken(lastKey: string): string {
  return Buffer.from(lastKey, 'utf8').toString('base64url')
}

function isWithinRoot(realRoot: string, candidateRealPath: string): boolean {
  const rel = path.relative(realRoot, candidateRealPath)
  return rel.length === 0 || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function inferPartitionFromPrefix(prefix: string): string | null {
  const segments = prefix.split('/').filter((seg) => seg.length > 0)
  const orgIdx = segments.findIndex((seg) => seg.startsWith('org_'))
  if (orgIdx >= 1) {
    const candidate = segments[orgIdx - 1]
    if (candidate && candidate !== 'public') {
      return candidate
    }
  }
  return null
}

async function collectFilesUnderRoot(
  walkRoot: string,
  normalizedPrefix: string,
): Promise<Array<{ key: string; size: number; lastModified: Date }>> {
  let realRoot: string
  try {
    realRoot = await fs.realpath(walkRoot)
    const rootStat = await fs.stat(realRoot)
    if (!rootStat.isDirectory()) return []
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }

  const results: Array<{ key: string; size: number; lastModified: Date }> = []
  const visitedDirs = new Set<string>([realRoot])

  const walk = async (currentDir: string, relativePrefix: string): Promise<void> => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true })
    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name)
      const entryKey = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name

      if (entry.isSymbolicLink()) {
        let targetReal: string
        let targetStat
        try {
          targetReal = await fs.realpath(entryPath)
          if (!isWithinRoot(realRoot, targetReal)) {
            continue
          }
          targetStat = await fs.stat(targetReal)
        } catch {
          // Ignore broken or inaccessible symlinks
          continue
        }

        if (targetStat.isDirectory()) {
          if (visitedDirs.has(targetReal)) continue
          visitedDirs.add(targetReal)
          await walk(targetReal, entryKey)
        } else if (targetStat.isFile()) {
          if (normalizedPrefix.length === 0 || entryKey.startsWith(normalizedPrefix)) {
            results.push({
              key: entryKey,
              size: targetStat.size,
              lastModified: targetStat.mtime,
            })
          }
        }
        continue
      }

      if (entry.isDirectory()) {
        let dirReal: string
        try {
          dirReal = await fs.realpath(entryPath)
        } catch {
          continue
        }
        if (!isWithinRoot(realRoot, dirReal) || visitedDirs.has(dirReal)) continue
        visitedDirs.add(dirReal)
        await walk(entryPath, entryKey)
        continue
      }

      if (entry.isFile()) {
        if (normalizedPrefix.length > 0 && !entryKey.startsWith(normalizedPrefix)) {
          continue
        }
        try {
          const stat = await fs.stat(entryPath)
          if (stat.isFile()) {
            results.push({
              key: entryKey,
              size: stat.size,
              lastModified: stat.mtime,
            })
          }
        } catch {
          // File may have been deleted concurrently
        }
      }
    }
  }

  await walk(realRoot, '')
  return results
}

export interface LocalStorageDriverOptions {
  readonly storageRoot?: string
  readonly partitionCode?: string
  readonly env?: Record<string, string | undefined>
  readonly resolvePartitionRoot?: (partitionCode: string) => string
}

export class LocalStorageDriver implements StorageDriverInstance {
  readonly key = LOCAL_STORAGE_DRIVER_KEY
  readonly providerId = LOCAL_STORAGE_PROVIDER_ID
  readonly capabilities: StorageCapabilities = LOCAL_STORAGE_CAPABILITIES

  private readonly storageRoot?: string
  private readonly defaultPartitionCode?: string
  private readonly env?: Record<string, string | undefined>
  private readonly customPartitionRootResolver?: (partitionCode: string) => string

  constructor(options: LocalStorageDriverOptions = {}) {
    this.storageRoot = options.storageRoot
    this.defaultPartitionCode = options.partitionCode
    this.env = options.env
    this.customPartitionRootResolver = options.resolvePartitionRoot
  }

  prepareStoragePath(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
  }): string {
    const orgSegment = resolveOrgSegment(payload.orgId ?? null)
    const tenantSegment = resolveTenantSegment(payload.tenantId ?? null)
    const safeName = sanitizeFileName(payload.fileName || 'file')
    const uniqueSuffix = randomUUID().replace(/-/g, '').slice(0, 12)
    const storedName = `${Date.now()}_${uniqueSuffix}_${safeName}`
    return path.join(orgSegment, tenantSegment, storedName).replace(/\\/g, '/')
  }

  async store(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    buffer: Buffer
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }> {
    const root = this.resolveRootForPartition(payload.partitionCode)
    const relativePath = payload.storagePath ?? this.prepareStoragePath(payload)
    const absolutePath = resolveContainedPath(root, relativePath)
    try {
      await this.assertNotEscapingSymlink(root, absolutePath, { allowMissingTarget: true })
      await fs.mkdir(path.dirname(absolutePath), { recursive: true })
      await this.assertNotEscapingSymlink(root, path.dirname(absolutePath), { allowMissingTarget: false })
      await fs.writeFile(absolutePath, payload.buffer, { flag: 'wx' })
    } catch (error) {
      throw mapLocalWriteError(error, relativePath)
    }
    return {
      storagePath: normalizeReturnPath(relativePath),
    }
  }

  async storeStream(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    stream: Readable
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }> {
    const root = this.resolveRootForPartition(payload.partitionCode)
    const relativePath = payload.storagePath ?? this.prepareStoragePath(payload)
    const absolutePath = resolveContainedPath(root, relativePath)
    let handle: FileHandle
    try {
      await this.assertNotEscapingSymlink(root, absolutePath, { allowMissingTarget: true })
      await fs.mkdir(path.dirname(absolutePath), { recursive: true })
      await this.assertNotEscapingSymlink(root, path.dirname(absolutePath), { allowMissingTarget: false })
      handle = await fs.open(absolutePath, 'wx')
    } catch (error) {
      throw mapLocalWriteError(error, relativePath)
    }
    try {
      await pipeline(payload.stream, createWriteStream('', { fd: handle.fd, autoClose: false }))
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.rm(absolutePath, { force: true }).catch(() => undefined)
      throw mapLocalWriteError(error, relativePath)
    }
    await handle.close()
    return {
      storagePath: normalizeReturnPath(relativePath),
    }
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    const root = this.resolveRootForPartition(partitionCode)
    const absolutePath = resolveContainedPath(root, storagePath)
    try {
      await this.assertNotEscapingSymlink(root, absolutePath)
      const handle = await fs.open(absolutePath, 'r')
      return handle.createReadStream()
    } catch (error) {
      throw mapLocalReadError(error, storagePath)
    }
  }

  async read(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const root = this.resolveRootForPartition(partitionCode)
    const absolutePath = resolveContainedPath(root, storagePath)
    try {
      await this.assertNotEscapingSymlink(root, absolutePath)
      const buffer = await fs.readFile(absolutePath)
      return { buffer }
    } catch (error) {
      throw mapLocalReadError(error, storagePath)
    }
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    // Always enforce containment before best-effort deletion.
    this.resolveAbsolutePath(partitionCode, storagePath)
    try {
      await this.deleteStrict(partitionCode, storagePath)
    } catch (error) {
      if (isStorageDriverError(error) && error.code === 'path_traversal') {
        throw error
      }
      // Backward-compatible best-effort removal.
    }
  }

  async deleteStrict(partitionCode: string, storagePath: string): Promise<void> {
    const root = this.resolveRootForPartition(partitionCode)
    const absolutePath = resolveContainedPath(root, storagePath)
    try {
      await this.assertNotEscapingSymlink(root, absolutePath, { allowMissingTarget: true })
      if (typeof fs.rm === 'function') await fs.rm(absolutePath, { force: true })
      else await fs.unlink(absolutePath)
    } catch (error) {
      if (isStorageDriverError(error) && error.code === 'path_traversal') throw error
      const code = getErrnoCode(error)
      const message = error instanceof Error ? error.message : ''
      if (code === 'ENOENT' || message.includes('ENOENT')) return
      throw mapLocalDeleteError(error, storagePath)
    }
  }

  async deletePendingUpload(partitionCode: string, storagePath: string): Promise<void> {
    await this.deleteStrict(partitionCode, storagePath)
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const root = this.resolveRootForPartition(partitionCode)
    const filePath = resolveContainedPath(root, storagePath)
    await this.assertNotEscapingSymlink(root, filePath, { allowMissingTarget: true })
    return {
      filePath,
      cleanup: async () => {
        // no-op: local path is the real file, do not delete
      },
    }
  }

  async listObjects(input: {
    prefix: string
    maxKeys?: number
    continuationToken?: string
    partitionCode?: string
  }): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }> {
    const normalizedPrefix = validateListPrefix(input.prefix)
    const maxKeys = Math.max(1, Math.min(1000, Math.floor(input.maxKeys ?? 1000)))
    const afterKey = decodeContinuationToken(input.continuationToken)

    const effectivePartition = input.partitionCode ?? this.defaultPartitionCode
    let collected: Array<{ key: string; size: number; lastModified: Date }>

    if (effectivePartition) {
      const walkRoot = this.resolveRootForPartition(effectivePartition)
      collected = await collectFilesUnderRoot(walkRoot, normalizedPrefix)
    } else {
      const inferredPartition = inferPartitionFromPrefix(normalizedPrefix)
      if (inferredPartition) {
        const walkRoot = this.resolveRootForPartition(inferredPartition)
        collected = await collectFilesUnderRoot(walkRoot, normalizedPrefix)
      } else {
        const baseRoot = resolveStorageRoot({
          storageRoot: this.storageRoot,
          env: this.env,
        })
        collected = await collectFilesUnderRoot(baseRoot, normalizedPrefix)

        // When listing directly with an `org_...` prefix without a bound partitionCode,
        // also inspect immediate partition subdirectories under baseRoot.
        if (collected.length === 0 && normalizedPrefix.startsWith('org_')) {
          try {
            const entries = await fs.readdir(baseRoot, { withFileTypes: true })
            for (const entry of entries) {
              if (!entry.isDirectory() || entry.name.startsWith('org_')) continue
              const subRoot = path.join(baseRoot, entry.name)
              const subFiles = await collectFilesUnderRoot(subRoot, normalizedPrefix)
              collected.push(...subFiles)
            }
          } catch (error) {
            const code = getErrnoCode(error)
            if (code !== 'ENOENT') throw error
          }
        }
      }
    }

    collected.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    const filtered = afterKey ? collected.filter((item) => item.key > afterKey) : collected
    const truncated = filtered.length > maxKeys
    const files = truncated ? filtered.slice(0, maxKeys) : filtered
    const nextContinuationToken =
      truncated && files.length > 0 ? encodeContinuationToken(files[files.length - 1].key) : undefined

    return {
      files,
      truncated,
      ...(nextContinuationToken ? { nextContinuationToken } : {}),
    }
  }

  async probe(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }> {
    if (signal?.aborted) {
      return { ok: false, code: 'timeout', detail: 'Storage probe aborted.' }
    }

    let targetRoot: string
    try {
      targetRoot = this.defaultPartitionCode
        ? this.resolveRootForPartition(this.defaultPartitionCode)
        : resolveStorageRoot({ storageRoot: this.storageRoot, env: this.env })
    } catch (error) {
      if (isStorageDriverError(error)) {
        return { ok: false, code: error.code, detail: error.message }
      }
      return {
        ok: false,
        code: 'probe_failed',
        detail: error instanceof Error ? error.message : 'Failed to resolve local storage root.',
      }
    }

    // Walk up to the nearest existing ancestor without mutating the filesystem.
    let current = path.resolve(targetRoot)
    while (true) {
      if (signal?.aborted) {
        return { ok: false, code: 'timeout', detail: 'Storage probe aborted.' }
      }
      try {
        const stat = await fs.stat(current)
        if (!stat.isDirectory()) {
          return {
            ok: false,
            code: 'probe_failed',
            detail: 'Configured local storage root path is not a directory.',
          }
        }
        await fs.access(current, fsConstants.R_OK | fsConstants.W_OK)
        return { ok: true }
      } catch (error) {
        const code = getErrnoCode(error)
        if (code === 'ENOENT') {
          const parent = path.dirname(current)
          if (parent === current) {
            return {
              ok: false,
              code: 'probe_failed',
              detail: 'Local storage root ancestor directory does not exist.',
            }
          }
          current = parent
          continue
        }
        if (code === 'EACCES' || code === 'EPERM') {
          return {
            ok: false,
            code: 'permission_denied',
            detail: 'Local storage root directory is not readable or writable.',
          }
        }
        return {
          ok: false,
          code: 'probe_failed',
          detail: error instanceof Error ? error.message : 'Local storage probe failed.',
        }
      }
    }
  }

  private resolveRootForPartition(partitionCode: string): string {
    if (this.customPartitionRootResolver) {
      return this.customPartitionRootResolver(partitionCode)
    }
    return resolvePartitionRoot(partitionCode, {
      storageRoot: this.storageRoot,
      env: this.env,
    })
  }

  private resolveAbsolutePath(partitionCode: string, storagePath: string): string {
    const root = this.resolveRootForPartition(partitionCode)
    return resolveContainedPath(root, storagePath)
  }

  private async assertNotEscapingSymlink(
    root: string,
    absolutePath: string,
    options: { allowMissingTarget?: boolean } = {},
  ): Promise<void> {
    if (typeof fs.realpath !== 'function') return
    let realRoot: string
    try {
      realRoot = await fs.realpath(root)
    } catch (error) {
      if (getErrnoCode(error) === 'ENOENT' && options.allowMissingTarget) {
        return
      }
      throw error
    }

    // Walk up to the nearest existing ancestor (catches both leaf symlinks AND intermediate directory symlinks)
    let cursor = path.resolve(absolutePath)
    while (true) {
      try {
        const realCursor = await fs.realpath(cursor)
        if (!isWithinRoot(realRoot, realCursor)) {
          throw new StorageDriverError(
            'path_traversal',
            '[internal] storage path symlink escapes its containment root',
          )
        }
        return
      } catch (error) {
        if (isStorageDriverError(error)) throw error
        const code = getErrnoCode(error)
        if (code !== 'ENOENT') {
          if (typeof fs.lstat === 'function') {
            const stat = await fs.lstat(cursor).catch(() => null)
            if (stat?.isSymbolicLink()) {
              throw new StorageDriverError(
                'path_traversal',
                '[internal] storage path symlink escapes its containment root',
              )
            }
          }
          throw error
        }
        if (!options.allowMissingTarget && cursor === path.resolve(absolutePath)) {
          throw error
        }
        const parent = path.dirname(cursor)
        if (parent === cursor) return
        cursor = parent
      }
    }
  }
}

export interface LocalStorageSettings {
  readonly storageRoot?: string
}

export type LocalStorageConfig = Record<string, unknown>

export const localStorageSettingsSchema: StorageSafeParseSchema<LocalStorageSettings> = {
  safeParse(input: unknown) {
    if (input === undefined || input === null) {
      return { success: true, data: {} }
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
      return {
        success: false,
        error: { issues: [{ path: [], message: 'Local storage settings must be an object.' }] },
      }
    }
    const rec = input as Record<string, unknown>
    if (rec.storageRoot !== undefined && rec.storageRoot !== null && rec.storageRoot !== '') {
      if (typeof rec.storageRoot !== 'string') {
        return {
          success: false,
          error: { issues: [{ path: ['storageRoot'], message: 'storageRoot must be a string.' }] },
        }
      }
      const trimmed = rec.storageRoot.trim()
      if (trimmed.length > 0 && !path.isAbsolute(trimmed)) {
        return {
          success: false,
          error: {
            issues: [
              {
                path: ['storageRoot'],
                message: `storageRoot must be an absolute path, received: ${trimmed}`,
              },
            ],
          },
        }
      }
      return { success: true, data: trimmed.length > 0 ? { storageRoot: trimmed } : {} }
    }
    return { success: true, data: {} }
  },
}

export const localStorageConfigSchema: StorageSafeParseSchema<LocalStorageConfig> = {
  safeParse(input: unknown) {
    if (input === undefined || input === null) {
      return { success: true, data: {} }
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
      return {
        success: false,
        error: { issues: [{ path: [], message: 'Local storage config must be an object.' }] },
      }
    }
    const rec = input as Record<string, unknown>
    const secretKeys = findForbiddenStorageConfigSecretKeys(rec)
    if (secretKeys.length > 0) {
      return {
        success: false,
        error: {
          issues: [
            {
              path: [],
              message: `Local storage config cannot contain secret keys: ${secretKeys.join(', ')}`,
            },
          ],
        },
      }
    }
    return { success: true, data: { ...rec } }
  },
}

export const localStorageDriver: StorageDriverDefinition<LocalStorageSettings, LocalStorageConfig> =
  defineStorageDriver<LocalStorageSettings, LocalStorageConfig>({
    contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
    id: LOCAL_STORAGE_PROVIDER_ID,
    driverKey: LOCAL_STORAGE_DRIVER_KEY,
    mode: 'local',
    edition: 'oss',
    capabilities: LOCAL_STORAGE_CAPABILITIES,
    configFields: [],
    settingsSchema: localStorageSettingsSchema,
    configSchema: localStorageConfigSchema,
    validateConfig({ settings }) {
      if (settings.storageRoot && !path.isAbsolute(settings.storageRoot)) {
        return false
      }
      return true
    },
    create({ settings }, host) {
      return new LocalStorageDriver({
        storageRoot: settings.storageRoot,
        partitionCode: host.partitionCode ?? host.namespace,
        env: host.env,
      })
    },
  })

export default localStorageDriver
