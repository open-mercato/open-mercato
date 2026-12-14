import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('data_exit').child({ component: 'local-workspace' })
const lockName = 'writer.sqlite'
const readyName = 'ready'
const workspaceName = /^data-exit-[0-9a-f-]{36}(?:-[0-9a-f-]{36})?-work-[a-zA-Z0-9]{6}(\.reaping)?$/
const reapingSuffix = '.reaping'

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function isBusy(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'errcode' in error && error.errcode === 5
}

export function reportWorkspaceError(error: unknown): void {
  logger.warn('Data exit workspace cleanup failed', { err: error })
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.workspace_cleanup_failed' })
  } catch {
    // Cleanup must remain independent of the telemetry backend.
  }
}

async function removeWorkspace(directory: string): Promise<void> {
  const reaping = `${directory}${reapingSuffix}`
  try {
    await fs.rename(directory, reaping)
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  await fs.rm(reaping, { recursive: true, force: true })
}

export async function createLocalWorkspace(prefix: string) {
  const directory = await fs.mkdtemp(`${prefix}-work-`)
  let lock: DatabaseSync | undefined
  try {
    lock = new DatabaseSync(path.join(directory, lockName), { timeout: 0 })
    lock.exec('BEGIN EXCLUSIVE')
    await fs.writeFile(path.join(directory, readyName), '', { flag: 'wx' })
    const writerLock = lock

    return {
      directory,
      async close() {
        writerLock.close()
        await removeWorkspace(directory)
      },
    }
  } catch (error) {
    lock?.close()
    await fs.rm(directory, { recursive: true, force: true }).catch(reportWorkspaceError)
    throw error
  }
}

async function reapWorkspace(directory: string): Promise<void> {
  const info = await fs.lstat(directory)
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) return
  if (directory.endsWith(reapingSuffix)) {
    await fs.rm(directory, { recursive: true, force: true })
    return
  }
  const ready = await fs.lstat(path.join(directory, readyName))
  const lockPath = path.join(directory, lockName)
  const lockInfo = await fs.lstat(lockPath)
  if (!ready.isFile() || !lockInfo.isFile()) return

  const lock = new DatabaseSync(lockPath, { timeout: 0 })
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    if (isBusy(error)) return
    throw error
  } finally {
    lock.close()
  }

  // A published workspace is used by only one lease attempt. Once its writer
  // lock is gone, no later worker can reopen this directory for writing.
  await removeWorkspace(directory)
}

export async function reapLocalWorkspaces(root: string): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isDirectory() || !workspaceName.test(entry.name)) continue
    try {
      await reapWorkspace(path.join(root, entry.name))
    } catch (error) {
      if (!isMissing(error)) reportWorkspaceError(error)
    }
  }
}
