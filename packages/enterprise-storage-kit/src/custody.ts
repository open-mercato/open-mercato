import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'

/**
 * Validates that a credential custody file (such as a GCP service-account key file)
 * is an absolute path to a regular non-symlink file with owner-only non-executable
 * permissions (`0600` or stricter, e.g. `0400`).
 *
 * Fails closed with `StorageDriverError('custody_permissions_unsafe')`.
 */
export async function assertSafeCustodyFile(
  filePath: string,
  label = 'Custody file',
): Promise<string> {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} must be an absolute file path.`,
    )
  }

  let info
  try {
    info = await lstat(trimmed)
  } catch (error) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} does not exist or is unreadable.`,
      { cause: error },
    )
  }

  if (info.isSymbolicLink() || !info.isFile()) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} must be a regular non-symlink file.`,
    )
  }

  // Reject any group/other permissions (0077) or execute bits (0111); allows 0600 and 0400.
  if ((info.mode & 0o177) !== 0) {
    throw new StorageDriverError(
      'custody_permissions_unsafe',
      `${label} must have owner-only non-executable permissions (0600).`,
    )
  }

  return trimmed
}
