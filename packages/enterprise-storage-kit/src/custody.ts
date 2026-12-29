import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'

/**
 * Validates that a credential custody file (such as a GCP service-account key file)
 * is an absolute path to a regular non-symlink file (with no symlinked parent
 * directories), owned by the current process user, with owner-only non-executable
 * permissions without special bits (`0600` or stricter, e.g. `0400`).
 *
 * Uses `O_NOFOLLOW` + `fstat` and parent-directory `realpath` verification to
 * defend against symlink swaps and TOCTOU races.
 *
 * Fails closed with `StorageDriverError('custody_permissions_unsafe')`.
 */
export async function assertSafeCustodyFile(
  filePath: string,
  label = 'Custody file',
): Promise<string> {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} must be an absolute file path.`,
    )
  }

  const normalizedPath = resolve(trimmed)
  const expectedParent = dirname(normalizedPath)
  const expectedFileName = basename(normalizedPath)

  let parentReal: string
  try {
    parentReal = await realpath(expectedParent)
  } catch (error) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} parent directory does not exist or is unreadable.`,
      { cause: error },
    )
  }

  if (parentReal !== expectedParent) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} must not traverse symbolic link parent directories.`,
    )
  }

  let lstatInfo
  try {
    lstatInfo = await lstat(normalizedPath)
  } catch (error) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} does not exist or is unreadable.`,
      { cause: error },
    )
  }

  if (lstatInfo.isSymbolicLink() || !lstatInfo.isFile()) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} must be a regular non-symlink file.`,
    )
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  let handle
  try {
    handle = await open(normalizedPath, openFlags)
  } catch (error) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} could not be safely opened without following symbolic links.`,
      { cause: error },
    )
  }

  try {
    const fdStat = await handle.stat()
    if (!fdStat.isFile()) {
      throw new StorageDriverError(
        'custody_permissions_unsafe',
        `${label} must be a regular non-symlink file.`,
      )
    }

    if (fdStat.dev !== lstatInfo.dev || fdStat.ino !== lstatInfo.ino) {
      throw new StorageDriverError(
        'custody_permissions_unsafe',
        `${label} changed during custody validation.`,
      )
    }

    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null
    if (currentUid !== null && fdStat.uid !== currentUid) {
      throw new StorageDriverError(
        'custody_permissions_unsafe',
        `${label} must be owned by the current process user.`,
      )
    }

    // Reject SUID/SGID/sticky (07000), group/other permissions (0077), and execute bits (0111); allows 0600 and 0400.
    if ((fdStat.mode & 0o7177) !== 0) {
      throw new StorageDriverError(
        'custody_permissions_unsafe',
        `${label} must have owner-only non-executable permissions without special bits (0600).`,
      )
    }

    const fileReal = await realpath(normalizedPath)
    if (fileReal !== join(parentReal, expectedFileName)) {
      throw new StorageDriverError(
        'custody_permissions_unsafe',
        `${label} must resolve directly within its verified parent directory.`,
      )
    }
  } finally {
    await handle.close().catch(() => undefined)
  }

  return normalizedPath
}
