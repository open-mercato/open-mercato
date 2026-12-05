import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const staleLockAgeMs = 30_000
const lockTimeoutMs = staleLockAgeMs + 5_000
const ownerPattern = /^(\d+)\.(\d+|local|unknown)\.[0-9a-f-]{36}$/

function processNamespace(): string {
  if (process.platform !== 'linux') return 'local'
  try {
    return /^pid:\[(\d+)\]$/.exec(fs.readlinkSync('/proc/self/ns/pid'))?.[1] ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

const namespace = processNamespace()

function snapshotPath(cacheDirectory: string, owner: string): string {
  return path.join(cacheDirectory, `.om-json-cache-${owner}.tmp`)
}

function removeEmptyLock(lockPath: string): void {
  try {
    fs.rmdirSync(lockPath)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
  }
}

function releaseOwner(lockPath: string, owner: string, snapshot: string): void {
  // Remove the pre-created snapshot before removing the owner marker. Writers
  // only open that file for update, so a reclaimed writer cannot recreate it.
  fs.rmSync(snapshot, { force: true })
  fs.rmSync(path.join(lockPath, owner), { force: true })
  removeEmptyLock(lockPath)
}

function ownerProcessExited(metadata: RegExpExecArray): boolean {
  if (namespace === 'unknown' || metadata[2] !== namespace) return false
  const pid = Number(metadata[1])
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function reclaimStaleOwner(lockPath: string, cacheDirectory: string): void {
  let owners: string[]
  try {
    owners = fs.readdirSync(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (owners.length === 0) {
    removeEmptyLock(lockPath)
    return
  }

  const owner = owners[0]
  const metadata = owners.length === 1 ? ownerPattern.exec(owner) : null
  if (!metadata) return

  const info = fs.statSync(path.join(lockPath, owner), { throwIfNoEntry: false })
  if (!info || (Date.now() - info.mtimeMs < staleLockAgeMs && !ownerProcessExited(metadata))) return
  releaseOwner(lockPath, owner, snapshotPath(cacheDirectory, owner))
}

function tryAcquire(lockPath: string, owner: string, snapshot: string): boolean {
  const candidate = path.join(path.dirname(lockPath), `.om-json-cache-${owner}.new`)
  fs.mkdirSync(candidate)
  try {
    fs.writeFileSync(path.join(candidate, owner), '')
    fs.writeFileSync(snapshot, '', { flag: 'wx', mode: 0o600 })
    fs.renameSync(candidate, lockPath)
    return true
  } catch (error) {
    fs.rmSync(snapshot, { force: true })
    fs.rmSync(candidate, { recursive: true, force: true })
    const { code } = error as NodeJS.ErrnoException
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || (process.platform === 'win32' && code === 'EPERM')) return false
    throw error
  }
}

export async function withSnapshotLock<Result>(cacheFile: string, write: (tempFile: string) => Result): Promise<Result> {
  const cacheDirectory = path.dirname(cacheFile)
  const lockDirectory = path.join(cacheDirectory, '.om-json-cache-locks')
  fs.mkdirSync(lockDirectory, { recursive: true })
  const lockPath = path.join(lockDirectory, path.basename(cacheFile))
  const owner = `${process.pid}.${namespace}.${randomUUID()}`
  const snapshot = snapshotPath(cacheDirectory, owner)
  const deadline = performance.now() + lockTimeoutMs
  while (!tryAcquire(lockPath, owner, snapshot)) {
    reclaimStaleOwner(lockPath, cacheDirectory)
    if (performance.now() >= deadline) throw new Error('[internal] Timed out acquiring the JSON cache lock')
    await delay(10 + Math.random() * 20)
  }

  try {
    return write(snapshot)
  } finally {
    releaseOwner(lockPath, owner, snapshot)
  }
}
