import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { posix as posixPath } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BackupStorageDriverError,
  defineBackupStorageDriver,
  type BackupStorageDownloadOptions,
  type BackupStorageDriverInstance,
  type BackupStorageEnvHint,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import {
  DEFAULT_REMOTE_TIMEOUT_MS,
  assertPrivateCustodyFile,
  computeCanonicalTargetFingerprint,
  digestAsyncIterable,
  ensureContainedLocalPath,
  ensurePrivateDirectory,
  normalizeRelativeArtifactPath,
  requireEnterpriseBackupStorageEnabled,
  trimBoundarySlashes,
  trimTrailingSlashes,
  writeStreamToPrivateFile,
} from '@open-mercato/enterprise-backup-storage-kit'
import {
  parseKnownHostsContent,
  verifyHostKeyAgainstKnownHosts,
  type HostKeyVerificationOutcome,
} from './knownHosts'

export {
  parseKnownHostsContent,
  verifyHostKeyAgainstKnownHosts,
  type HostKeyVerificationOutcome,
  type KnownHostEntry,
} from './knownHosts'

export const SSH_PROVIDER_ID = 'open-mercato/ssh' as const

export const SSH_REQUIRED_ENV: readonly BackupStorageEnvHint[] = [
  {
    envVar: 'OM_BACKUP_SSH_HOST',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_SSH_HOST',
    defaultHint: 'SSH/SFTP target hostname or IP address',
  },
  {
    envVar: 'OM_BACKUP_SSH_USER',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_SSH_USER',
    defaultHint: 'SSH username on the backup storage host',
  },
  {
    envVar: 'OM_BACKUP_SSH_REMOTE_DIR',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_SSH_REMOTE_DIR',
    defaultHint: 'Absolute remote directory path for encrypted backups',
  },
  {
    envVar: 'OM_BACKUP_SSH_PRIVATE_KEY_FILE',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_SSH_PRIVATE_KEY_FILE',
    defaultHint: 'Path to 0600 SSH private key file for SFTP authentication',
  },
  {
    envVar: 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_SSH_KNOWN_HOSTS_FILE',
    defaultHint: 'Path to 0600 dedicated OpenSSH known_hosts file pinning the server host key',
  },
] as const

export const sshSettingsSchema = z.object({
  host: z.string().trim().min(1, 'OM_BACKUP_SSH_HOST is required'),
  port: z.coerce.number().int().min(1).max(65535).optional().default(22),
  username: z.string().trim().min(1, 'OM_BACKUP_SSH_USER is required'),
  remoteDir: z
    .string()
    .trim()
    .min(1, 'OM_BACKUP_SSH_REMOTE_DIR is required')
    .refine((p) => p.startsWith('/'), 'OM_BACKUP_SSH_REMOTE_DIR must be an absolute POSIX path')
    .refine((p) => !p.includes('\0') && !p.split('/').includes('..'), 'OM_BACKUP_SSH_REMOTE_DIR contains unsafe path segments'),
  privateKeyFile: z.string().trim().min(1, 'OM_BACKUP_SSH_PRIVATE_KEY_FILE is required'),
  knownHostsFile: z.string().trim().min(1, 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE is required'),
  passphraseFile: z.string().trim().min(1).optional(),
  timeoutMs: z.coerce.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
})

export type SshBackupStorageSettings = z.infer<typeof sshSettingsSchema>

export function readSshSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  return {
    host: env.OM_BACKUP_SSH_HOST?.trim() ?? '',
    port: env.OM_BACKUP_SSH_PORT?.trim() || 22,
    username: env.OM_BACKUP_SSH_USER?.trim() ?? '',
    remoteDir: env.OM_BACKUP_SSH_REMOTE_DIR?.trim() ?? '',
    privateKeyFile: env.OM_BACKUP_SSH_PRIVATE_KEY_FILE?.trim() ?? '',
    knownHostsFile: env.OM_BACKUP_SSH_KNOWN_HOSTS_FILE?.trim() ?? '',
    passphraseFile: env.OM_BACKUP_SSH_PASSPHRASE_FILE?.trim() || undefined,
    timeoutMs: env.OM_BACKUP_SSH_TIMEOUT_MS?.trim() || undefined,
  }
}

export function normalizeRemoteDir(dir: string): string {
  const normalized = posixPath.normalize(dir.trim())
  const trimmed = normalized.length > 1 ? trimTrailingSlashes(normalized) : normalized
  if (!trimmed.startsWith('/') || trimmed.includes('\0') || trimmed.split('/').includes('..')) {
    throw new BackupStorageDriverError('invalid_settings', 'Remote directory must be an absolute safe POSIX path.')
  }
  return trimmed
}

export function computeSshFingerprint(settings: SshBackupStorageSettings): string {
  const normalizedDir = normalizeRemoteDir(settings.remoteDir)
  return computeCanonicalTargetFingerprint([
    SSH_PROVIDER_ID,
    settings.host.trim().toLowerCase(),
    String(settings.port ?? 22),
    normalizedDir,
  ])
}

export interface SftpEntryLike {
  readonly filename: string
  readonly attrs: {
    isDirectory(): boolean
    isSymbolicLink(): boolean
    isFile(): boolean
  }
}

export interface SftpSessionLike {
  readonly supportsPosixRename: boolean
  realpath(remotePath: string): Promise<string>
  lstat(remotePath: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }>
  readdir(remotePath: string): Promise<SftpEntryLike[]>
  mkdir(remotePath: string, mode?: number): Promise<void>
  createWriteStream(remotePath: string, options?: { mode?: number }): NodeJS.WritableStream
  createReadStream(remotePath: string): AsyncIterable<Uint8Array> & NodeJS.ReadableStream
  posixRename(srcPath: string, destPath: string): Promise<void>
  unlink(remotePath: string): Promise<void>
  rmdir(remotePath: string): Promise<void>
  close(): Promise<void>
}

export type SftpSessionFactory = (signal?: AbortSignal) => Promise<SftpSessionLike>

function isSftpNotFound(error: unknown): boolean {
  const code = (error as { code?: number | string })?.code
  return code === 2 || code === 'ENOENT' || /No such file/i.test(error instanceof Error ? error.message : String(error))
}

function assertSafeBackupSegment(storagePrefix: string): string {
  const trimmed = trimBoundarySlashes(storagePrefix.trim())
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new BackupStorageDriverError('invalid_settings', 'Invalid remote backup storage prefix.')
  }
  const parts = trimmed.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new BackupStorageDriverError('invalid_settings', 'Remote backup storage prefix must not traverse directories.')
  }
  return parts.join('/')
}

async function ensureVerifiedRemoteRoot(sftp: SftpSessionLike, remoteDir: string): Promise<string> {
  let info
  try {
    info = await sftp.lstat(remoteDir)
  } catch (error) {
    throw new BackupStorageDriverError(
      'probe_failed',
      `Remote SSH backup directory "${remoteDir}" does not exist or cannot be stat'd.`,
      { cause: error },
    )
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      `Remote SSH backup directory "${remoteDir}" must be a real non-symlink directory.`,
    )
  }
  const resolved = await sftp.realpath(remoteDir)
  return normalizeRemoteDir(resolved)
}

async function ensureRemoteSubdirs(sftp: SftpSessionLike, rootDir: string, relDir: string): Promise<string> {
  const parts = relDir.split('/').filter(Boolean)
  let current = rootDir
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new BackupStorageDriverError('invalid_settings', 'Unsafe remote directory segment.')
    }
    current = posixPath.join(current, part)
    try {
      const st = await sftp.lstat(current)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BackupStorageDriverError('custody_permissions_unsafe', `Remote path "${current}" is a symlink or non-directory.`)
      }
    } catch (error) {
      if (error instanceof BackupStorageDriverError) throw error
      if (!isSftpNotFound(error)) throw error
      await sftp.mkdir(current, 0o700)
    }
  }
  return current
}

function assertRemotePathContained(realRoot: string, candidate: string): string {
  const normalized = posixPath.normalize(candidate)
  const rel = posixPath.relative(realRoot, normalized)
  if (!rel || rel.startsWith('..') || posixPath.isAbsolute(rel)) {
    throw new BackupStorageDriverError('invalid_settings', 'Remote SFTP path escapes configured remote directory.')
  }
  return normalized
}

/**
 * Walks every path segment under `realRoot` using `lstat` to reject symlinked intermediate
 * directories or symlinked leaf directories/files, then confirms `realpath` stays contained.
 * Returns null if the target path does not exist (ENOENT).
 */
async function resolveExistingRemotePathSafe(
  sftp: SftpSessionLike,
  realRoot: string,
  relPath: string,
  expectedKind: 'file' | 'directory',
): Promise<string | null> {
  const parts = relPath.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new BackupStorageDriverError('invalid_settings', 'Unsafe remote SFTP relative path.')
  }
  let current = realRoot
  for (let i = 0; i < parts.length; i += 1) {
    current = posixPath.join(current, parts[i]!)
    let st
    try {
      st = await sftp.lstat(current)
    } catch (error) {
      if (isSftpNotFound(error)) return null
      throw error
    }
    if (st.isSymbolicLink()) {
      throw new BackupStorageDriverError(
        'custody_permissions_unsafe',
        `Remote SFTP path "${current}" is a symlink and is refused.`,
      )
    }
    const isLeaf = i === parts.length - 1
    if (isLeaf) {
      if (expectedKind === 'file' && !st.isFile()) return null
      if (expectedKind === 'directory' && !st.isDirectory()) {
        throw new BackupStorageDriverError(
          'custody_permissions_unsafe',
          `Remote SFTP path "${current}" is not a directory.`,
        )
      }
    } else if (!st.isDirectory()) {
      return null
    }
  }
  const resolved = await sftp.realpath(current)
  return assertRemotePathContained(realRoot, resolved)
}

function resolveSshDescriptor(settings: SshBackupStorageSettings) {
  const normalizedRemoteDir = normalizeRemoteDir(settings.remoteDir)
  const port = settings.port ?? 22
  const timeoutMs = settings.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  const fingerprint = computeSshFingerprint(settings)

  return {
    providerId: SSH_PROVIDER_ID,
    kind: 'ssh',
    mode: 'remote',
    label: `SSH/SFTP · ${settings.host}${port === 22 ? '' : `:${port}`}`,
    fingerprint,
    timeoutMs,
    capabilities: {
      multipartUpload: false,
      chunkVerification: true,
      orphanedUploadCleanup: true,
      atomicManifestPublish: true,
    },
    destination: {
      host: port === 22 ? settings.host : `${settings.host}:${port}`,
      prefix: normalizedRemoteDir,
      directoryName: posixPath.basename(normalizedRemoteDir) || normalizedRemoteDir,
    },
  } satisfies BackupStorageTargetDescriptor
}

export function createSshDriverFromSessionFactory(
  settings: SshBackupStorageSettings,
  openSession: SftpSessionFactory,
): BackupStorageDriverInstance {
  const descriptor = resolveSshDescriptor(settings)
  const normalizedRemoteDir = descriptor.destination.prefix
  const { timeoutMs } = descriptor

  async function withSession<T>(signal: AbortSignal | undefined, fn: (sftp: SftpSessionLike, realRoot: string) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    const sftp = await openSession(signal)
    try {
      const realRoot = await ensureVerifiedRemoteRoot(sftp, normalizedRemoteDir)
      return await fn(sftp, realRoot)
    } finally {
      await sftp.close().catch(() => undefined)
    }
  }

  async function walkRemoteFiles(
    sftp: SftpSessionLike,
    baseDir: string,
    relPrefix: string,
    includeTmp: boolean,
    out: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    let entries: SftpEntryLike[]
    try {
      entries = await sftp.readdir(baseDir)
    } catch (error) {
      if (isSftpNotFound(error)) return
      throw error
    }
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue
      if (entry.attrs.isSymbolicLink()) continue
      const full = posixPath.join(baseDir, entry.filename)
      const rel = relPrefix ? `${relPrefix}/${entry.filename}` : entry.filename
      if (entry.attrs.isDirectory()) {
        await walkRemoteFiles(sftp, full, rel, includeTmp, out, signal)
      } else if (entry.attrs.isFile()) {
        if (!includeTmp && entry.filename.startsWith('.tmp.')) continue
        out.push(rel)
      }
    }
  }

  async function removeRemoteTree(sftp: SftpSessionLike, dirPath: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    let entries: SftpEntryLike[]
    try {
      entries = await sftp.readdir(dirPath)
    } catch (error) {
      if (isSftpNotFound(error)) return
      throw error
    }
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue
      const full = posixPath.join(dirPath, entry.filename)
      if (entry.attrs.isDirectory() && !entry.attrs.isSymbolicLink()) {
        await removeRemoteTree(sftp, full, signal)
      } else {
        await sftp.unlink(full).catch((err) => {
          if (!isSftpNotFound(err)) throw err
        })
      }
    }
    await sftp.rmdir(dirPath).catch((err) => {
      if (!isSftpNotFound(err)) throw err
    })
  }

  return {
    descriptor,
    storagePrefixForBackup(engineBackupId: string): string {
      return assertSafeBackupSegment(engineBackupId)
    },

    async probe(operation, signal) {
      try {
        return await withSession(signal, async (sftp, realRoot) => {
          if (!sftp.supportsPosixRename) {
            return {
              ok: false,
              code: 'unsupported_server_extension',
              detail:
                'Remote SFTP server does not advertise posix-rename@openssh.com; atomic overwrite is required.',
            }
          }
          await sftp.readdir(realRoot)
          if (operation === 'write') {
            const probeTmp = posixPath.join(realRoot, `.tmp.probe-${randomUUID()}`)
            await pipeline(
              Readable.from([Buffer.from('ok')]),
              sftp.createWriteStream(probeTmp, { mode: 0o600 }),
              ...(signal ? [{ signal }] : []),
            )
            await sftp.unlink(probeTmp).catch(() => undefined)
          }
          return { ok: true, detail: `SSH/SFTP target reachable with posix-rename@openssh.com (${operation}).` }
        })
      } catch (error) {
        if (error instanceof BackupStorageDriverError) {
          return { ok: false, code: error.code, detail: error.message }
        }
        const message = error instanceof Error ? error.message : String(error)
        return { ok: false, code: 'probe_failed', detail: message }
      }
    },

    async uploadFile(storagePrefix, relativePath, localPath, signal) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      const cleanRel = normalizeRelativeArtifactPath(relativePath)
      await withSession(signal, async (sftp, realRoot) => {
        if (!sftp.supportsPosixRename) {
          throw new BackupStorageDriverError(
            'unsupported_server_extension',
            'Remote SFTP server does not advertise posix-rename@openssh.com.',
          )
        }
        const targetRel = `${cleanPrefix}/${cleanRel}`
        const targetParentRel = posixPath.dirname(targetRel)
        const targetDir = await ensureRemoteSubdirs(sftp, realRoot, targetParentRel)
        const targetPath = assertRemotePathContained(realRoot, posixPath.join(targetDir, posixPath.basename(targetRel)))
        const tmpPath = assertRemotePathContained(realRoot, posixPath.join(targetDir, `.tmp.${randomUUID()}`))
        try {
          await pipeline(
            createReadStream(localPath),
            sftp.createWriteStream(tmpPath, { mode: 0o600 }),
            ...(signal ? [{ signal }] : []),
          )
          await sftp.posixRename(tmpPath, targetPath)
        } catch (error) {
          await sftp.unlink(tmpPath).catch(() => undefined)
          if (error instanceof BackupStorageDriverError) throw error
          throw new BackupStorageDriverError(
            'upload_failed',
            `SSH/SFTP upload failed for ${cleanRel}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
      })
    },

    async verifyUploadedChunk(storagePrefix, relativePath, expected, signal) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      const cleanRel = normalizeRelativeArtifactPath(relativePath)
      return withSession(signal, async (sftp, realRoot) => {
        try {
          const remotePath = await resolveExistingRemotePathSafe(
            sftp,
            realRoot,
            `${cleanPrefix}/${cleanRel}`,
            'file',
          )
          if (!remotePath) return false
          const { sha256, bytes } = await digestAsyncIterable(sftp.createReadStream(remotePath), signal)
          return sha256 === expected.sha256 && bytes.toString() === expected.cipherBytes
        } catch (error) {
          if (error instanceof BackupStorageDriverError) throw error
          if (isSftpNotFound(error)) return false
          throw new BackupStorageDriverError(
            'download_failed',
            `SSH/SFTP chunk verification failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
      })
    },

    async listUploadedPaths(storagePrefix, signal) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      return withSession(signal, async (sftp, realRoot) => {
        const artifactDir = await resolveExistingRemotePathSafe(sftp, realRoot, cleanPrefix, 'directory')
        if (!artifactDir) return new Set<string>()
        const files: string[] = []
        await walkRemoteFiles(sftp, artifactDir, '', false, files, signal)
        return new Set(files)
      })
    },

    async downloadFile(storagePrefix, relativePath, destPath, options: BackupStorageDownloadOptions = {}) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      const cleanRel = normalizeRelativeArtifactPath(relativePath)
      return withSession(options.signal, async (sftp, realRoot) => {
        let remotePath: string | null
        try {
          remotePath = await resolveExistingRemotePathSafe(
            sftp,
            realRoot,
            `${cleanPrefix}/${cleanRel}`,
            'file',
          )
        } catch (error) {
          if (error instanceof BackupStorageDriverError) throw error
          if (isSftpNotFound(error)) return null
          throw new BackupStorageDriverError(
            'download_failed',
            `SSH/SFTP stat failed for ${cleanRel}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
        if (!remotePath) return null
        return writeStreamToPrivateFile(destPath, sftp.createReadStream(remotePath), options)
      })
    },

    async downloadArtifact(storagePrefix, stagingDir, options = {}) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      const localRoot = await ensurePrivateDirectory(stagingDir)
      return withSession(options.signal, async (sftp, realRoot) => {
        const artifactDir = await resolveExistingRemotePathSafe(sftp, realRoot, cleanPrefix, 'directory')
        if (!artifactDir) {
          throw new BackupStorageDriverError('artifact_not_found', 'Backup artifact not found on SSH/SFTP host.')
        }
        const files: string[] = []
        await walkRemoteFiles(sftp, artifactDir, '', false, files, options.signal)
        if (files.length === 0) {
          throw new BackupStorageDriverError('artifact_not_found', 'Backup artifact not found on SSH/SFTP host.')
        }
        let totalBytes = 0n
        for (const relPath of files) {
          const remotePath = await resolveExistingRemotePathSafe(
            sftp,
            realRoot,
            `${cleanPrefix}/${relPath}`,
            'file',
          )
          if (!remotePath) continue
          const localDest = await ensureContainedLocalPath(localRoot, relPath)
          const remaining =
            options.maxDownloadBytes !== undefined ? options.maxDownloadBytes - totalBytes : undefined
          if (remaining !== undefined && remaining < 0n) {
            throw new BackupStorageDriverError('staging_limit_exceeded', 'Remote download exceeded maxDownloadBytes.')
          }
          const downloaded = await writeStreamToPrivateFile(
            localDest,
            sftp.createReadStream(remotePath),
            {
              signal: options.signal,
              maxDownloadBytes: remaining,
              reserveBytes: options.reserveBytes,
            },
          )
          totalBytes += downloaded.bytes
        }
        return localRoot
      })
    },

    async deleteArtifact(storagePrefix, signal) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      await withSession(signal, async (sftp, realRoot) => {
        const artifactDir = await resolveExistingRemotePathSafe(sftp, realRoot, cleanPrefix, 'directory')
        if (!artifactDir) return
        await removeRemoteTree(sftp, artifactDir, signal)
      })
    },

    async cleanupOrphanedUploads(storagePrefix, signal) {
      const cleanPrefix = assertSafeBackupSegment(storagePrefix)
      await withSession(signal, async (sftp, realRoot) => {
        const artifactDir = await resolveExistingRemotePathSafe(sftp, realRoot, cleanPrefix, 'directory')
        if (!artifactDir) return
        const allFiles: string[] = []
        await walkRemoteFiles(sftp, artifactDir, '', true, allFiles, signal)
        for (const rel of allFiles) {
          if (!posixPath.basename(rel).startsWith('.tmp.')) continue
          const full = await resolveExistingRemotePathSafe(sftp, realRoot, `${cleanPrefix}/${rel}`, 'file')
          if (full) await sftp.unlink(full).catch(() => undefined)
        }
      })
    },
  }
}

async function openRealSsh2SftpSession(
  settings: SshBackupStorageSettings,
  privateKey: Buffer,
  passphrase: string | undefined,
  knownHostsEntries: ReturnType<typeof parseKnownHostsContent>,
  signal?: AbortSignal,
): Promise<SftpSessionLike> {
  const { Client } = await import('ssh2')
  const port = settings.port ?? 22
  const timeoutMs = Math.min(settings.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS, 60_000)

  return new Promise<SftpSessionLike>((resolveSession, rejectSession) => {
    const conn = new Client()
    let hostKeyOutcome: HostKeyVerificationOutcome | null = null
    let settled = false

    const finishErr = (err: Error) => {
      signal?.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      conn.end()
      rejectSession(err)
    }

    const onAbort = () => {
      conn.end()
      finishErr(new BackupStorageDriverError('timeout', 'SSH/SFTP operation aborted.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    conn.on('close', () => {
      if (!settled) {
        finishErr(new BackupStorageDriverError('probe_failed', 'SSH connection closed before SFTP session was ready.'))
      }
    })

    conn.on('error', (err: Error) => {
      if (hostKeyOutcome === 'revoked') {
        finishErr(
          new BackupStorageDriverError(
            'host_key_mismatch',
            `SSH host key for ${settings.host}:${port} is explicitly @revoked in known_hosts.`,
            { cause: err },
          ),
        )
        return
      }
      if (hostKeyOutcome === 'mismatch') {
        finishErr(
          new BackupStorageDriverError(
            'host_key_mismatch',
            `SSH host key for ${settings.host}:${port} does not match pinned known_hosts.`,
            { cause: err },
          ),
        )
        return
      }
      const level = (err as { level?: string }).level
      if (level === 'client-authentication') {
        finishErr(new BackupStorageDriverError('auth_failed', `SSH authentication failed: ${err.message}`, { cause: err }))
        return
      }
      finishErr(new BackupStorageDriverError('probe_failed', `SSH connection failed: ${err.message}`, { cause: err }))
    })

    conn.on('ready', () => {
      conn.sftp((sftpErr, sftp) => {
        if (sftpErr || !sftp) {
          finishErr(
            new BackupStorageDriverError(
              'probe_failed',
              `Failed to initialize SFTP subsystem: ${sftpErr?.message ?? 'unknown error'}`,
              { cause: sftpErr },
            ),
          )
          return
        }

        // ssh2 stores server SFTP extensions on `_extensions` (value '1' for posix-rename@openssh.com)
        const exts = (sftp as unknown as { _extensions?: Record<string, string>; _exts?: Record<string, string> })
          ._extensions ?? (sftp as unknown as { _exts?: Record<string, string> })._exts ?? {}
        const supportsPosixRename =
          typeof sftp.ext_openssh_rename === 'function' &&
          exts['posix-rename@openssh.com'] === '1'

        const session: SftpSessionLike = {
          supportsPosixRename,
          realpath: (p) =>
            new Promise((res, rej) => sftp.realpath(p, (e, abs) => (e ? rej(e) : res(abs)))),
          lstat: (p) =>
            new Promise((res, rej) => sftp.lstat(p, (e, stats) => (e ? rej(e) : res(stats)))),
          readdir: (p) =>
            new Promise((res, rej) =>
              sftp.readdir(p, (e, list) =>
                e
                  ? rej(e)
                  : res(
                      list.map((item) => ({
                        filename: item.filename,
                        attrs: {
                          isDirectory: () => item.attrs.isDirectory(),
                          isSymbolicLink: () => item.attrs.isSymbolicLink(),
                          isFile: () => item.attrs.isFile(),
                        },
                      })),
                    ),
              ),
            ),
          mkdir: (p, mode = 0o700) =>
            new Promise((res, rej) => sftp.mkdir(p, { mode }, (e) => (e ? rej(e) : res()))),
          createWriteStream: (p, opts) =>
            sftp.createWriteStream(p, { mode: opts?.mode ?? 0o600 }),
          createReadStream: (p) =>
            sftp.createReadStream(p) as unknown as AsyncIterable<Uint8Array> & NodeJS.ReadableStream,
          posixRename: (src, dst) =>
            new Promise((res, rej) => sftp.ext_openssh_rename(src, dst, (e) => (e ? rej(e) : res()))),
          unlink: (p) => new Promise((res, rej) => sftp.unlink(p, (e) => (e ? rej(e) : res()))),
          rmdir: (p) => new Promise((res, rej) => sftp.rmdir(p, (e) => (e ? rej(e) : res()))),
          close: async () => {
            signal?.removeEventListener('abort', onAbort)
            sftp.end()
            conn.end()
          },
        }

        if (!settled) {
          settled = true
          resolveSession(session)
        }
      })
    })

    // IMPORTANT: omit hostHash so ssh2 passes the raw wire-format host key Buffer to hostVerifier
    conn.connect({
      host: settings.host,
      port,
      username: settings.username,
      privateKey,
      ...(passphrase ? { passphrase } : {}),
      readyTimeout: timeoutMs,
      hostVerifier: (rawKey: Buffer | string) => {
        const keyBuf = Buffer.isBuffer(rawKey) ? rawKey : Buffer.from(rawKey, 'binary')
        hostKeyOutcome = verifyHostKeyAgainstKnownHosts({
          entries: knownHostsEntries,
          host: settings.host,
          port,
          serverKey: keyBuf,
        })
        return hostKeyOutcome === 'accepted'
      },
    })
  })
}

export const sshBackupStorageDriver = defineBackupStorageDriver<SshBackupStorageSettings>({
  contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  id: SSH_PROVIDER_ID,
  kind: 'ssh',
  mode: 'remote',
  edition: 'enterprise',
  settingsSchema: sshSettingsSchema,
  resolveStaticDescriptor: resolveSshDescriptor,
  async create(settings): Promise<BackupStorageDriverInstance> {
    requireEnterpriseBackupStorageEnabled()
    await assertPrivateCustodyFile(settings.privateKeyFile, 'OM_BACKUP_SSH_PRIVATE_KEY_FILE')
    await assertPrivateCustodyFile(settings.knownHostsFile, 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE')
    if (settings.passphraseFile) {
      await assertPrivateCustodyFile(settings.passphraseFile, 'OM_BACKUP_SSH_PASSPHRASE_FILE')
    }

    const [privateKey, knownHostsRaw, passphrase] = await Promise.all([
      readFile(settings.privateKeyFile),
      readFile(settings.knownHostsFile, 'utf8'),
      settings.passphraseFile ? readFile(settings.passphraseFile, 'utf8').then((v) => v.trim()) : Promise.resolve(undefined),
    ])

    const knownHostsEntries = parseKnownHostsContent(knownHostsRaw)
    if (knownHostsEntries.length === 0) {
      throw new BackupStorageDriverError(
        'invalid_settings',
        'OM_BACKUP_SSH_KNOWN_HOSTS_FILE contains no valid host key entries.',
      )
    }

    return createSshDriverFromSessionFactory(settings, (signal) =>
      openRealSsh2SftpSession(settings, privateKey, passphrase, knownHostsEntries, signal),
    )
  },
})

export default sshBackupStorageDriver
