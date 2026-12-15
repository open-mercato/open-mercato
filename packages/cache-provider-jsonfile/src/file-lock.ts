import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const staleLockAgeMs = 30_000
const lockTimeoutMs = staleLockAgeMs + 5_000
const ownerPattern = /^(\d+)\.(\d+|local|unknown)\.[0-9a-f-]{36}$/
const artifactPrefix = '.om-json-cache-'
const recentlySwept = new Set<string>()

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
  return path.join(cacheDirectory, `${artifactPrefix}${owner}.tmp`)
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

function isStale(metadata: RegExpExecArray, mtimeMs: number): boolean {
  return Date.now() - mtimeMs >= staleLockAgeMs || ownerProcessExited(metadata)
}

function artifactOwner(name: string, suffix: '.new' | '.tmp'): RegExpExecArray | null {
  if (!name.startsWith(artifactPrefix) || !name.endsWith(suffix)) return null
  return ownerPattern.exec(name.slice(artifactPrefix.length, -suffix.length))
}

function readOwners(lockPath: string): string[] | undefined {
  try {
    return fs.readdirSync(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function discardStaleCandidates(cacheFile: string, lockPath: string): void {
  const lockDirectory = path.dirname(lockPath)
  for (const entry of fs.readdirSync(lockDirectory, { withFileTypes: true })) {
    const metadata = entry.isDirectory() && artifactOwner(entry.name, '.new')
    if (!metadata || entry.name === path.basename(lockPath)) continue
    const candidate = path.join(lockDirectory, entry.name)
    const info = fs.lstatSync(candidate, { throwIfNoEntry: false })
    if (!info?.isDirectory() || !isStale(metadata, info.mtimeMs)) continue
    const markers = readOwners(candidate)
    if (!markers) continue
    if (markers.length === 0) {
      removeEmptyLock(candidate)
      continue
    }
    const owner = metadata[0]
    if (markers.length !== 1 || markers[0] !== owner) continue
    const marker = fs.lstatSync(path.join(candidate, owner), { throwIfNoEntry: false })
    if (!marker?.isFile() || marker.size !== 0) continue
    const staging = snapshotPath(path.dirname(cacheFile), owner)
    if (staging === cacheFile) continue
    const staged = fs.lstatSync(staging, { throwIfNoEntry: false })
    if (staged && (!staged.isFile() || staged.size !== 0 || !isStale(metadata, staged.mtimeMs))) continue
    // Atomically claim the candidate before removing its marker. A paused
    // writer may still be trying to publish it as a sibling cache's lock.
    try {
      fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK)
      fs.renameSync(candidate, lockPath)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') continue
      throw error
    }
    fs.rmSync(path.join(lockPath, owner), { force: true })
    removeEmptyLock(lockPath)
  }
}

function sweepAbandonedPreparations(cacheFile: string, lockPath: string): void {
  const lockDirectory = path.dirname(lockPath)
  if (recentlySwept.has(lockDirectory)) return
  recentlySwept.add(lockDirectory)
  setTimeout(() => recentlySwept.delete(lockDirectory), staleLockAgeMs).unref()

  const cacheDirectory = path.dirname(cacheFile)
  const snapshots = new Set<string>()
  try {
    discardStaleCandidates(cacheFile, lockPath)
    for (const entry of fs.readdirSync(cacheDirectory, { withFileTypes: true })) {
      const metadata = entry.isFile() && artifactOwner(entry.name, '.tmp')
      if (!metadata || entry.name === path.basename(cacheFile)) continue
      const snapshot = path.join(cacheDirectory, entry.name)
      const info = fs.lstatSync(snapshot, { throwIfNoEntry: false })
      if (!info?.isFile() || info.size !== 0 || !isStale(metadata, info.mtimeMs)) continue
      const candidate = path.join(lockDirectory, `${artifactPrefix}${metadata[0]}.new`)
      if (!fs.lstatSync(candidate, { throwIfNoEntry: false })) snapshots.add(metadata[0])
    }
    if (!snapshots.size) return

    // Once a candidate is gone its unique owner can only be in a published
    // lock or finished. Check all sibling locks before removing staging files.
    for (const entry of fs.readdirSync(lockDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const owner of readOwners(path.join(lockDirectory, entry.name)) ?? []) snapshots.delete(owner)
    }
    for (const owner of snapshots) fs.rmSync(snapshotPath(cacheDirectory, owner), { force: true })
  } catch {
    // Housekeeping can be retried on a later write if a directory is unreadable.
  }
}

function reclaimStaleOwner(lockPath: string, cacheDirectory: string): void {
  const owners = readOwners(lockPath)
  if (!owners) return
  if (owners.length === 0) {
    removeEmptyLock(lockPath)
    return
  }

  const owner = owners[0]
  const metadata = owners.length === 1 ? ownerPattern.exec(owner) : null
  if (!metadata) return

  const info = fs.statSync(path.join(lockPath, owner), { throwIfNoEntry: false })
  if (!info || !isStale(metadata, info.mtimeMs)) return
  releaseOwner(lockPath, owner, snapshotPath(cacheDirectory, owner))
}

function tryAcquire(lockPath: string, owner: string, snapshot: string): boolean {
  const candidate = path.join(path.dirname(lockPath), `${artifactPrefix}${owner}.new`)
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
  const deadline = performance.now() + lockTimeoutMs
  while (true) {
    const owner = `${process.pid}.${namespace}.${randomUUID()}`
    const snapshot = snapshotPath(cacheDirectory, owner)
    if (tryAcquire(lockPath, owner, snapshot)) {
      try {
        return write(snapshot)
      } finally {
        releaseOwner(lockPath, owner, snapshot)
        sweepAbandonedPreparations(cacheFile, lockPath)
      }
    }
    reclaimStaleOwner(lockPath, cacheDirectory)
    if (performance.now() >= deadline) throw new Error('[internal] Timed out acquiring the JSON cache lock')
    await delay(10 + Math.random() * 20)
  }
}
