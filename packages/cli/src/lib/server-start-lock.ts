import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

type ServerStartLockRecord = {
  pid: number
  port: string | null
  startedAt: string
  processStartTime: string | null
  bootId: string | null
  token: string | null
}

export type ServerStartLockHandle = {
  lockPath: string
  release: () => void
}

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id'
const STAT_FIRST_FIELD_AFTER_COMMAND = 3
const STAT_START_TIME_FIELD = 22
const TAKEOVER_BUSY_WAIT_MS = 25
const MAX_LOCK_RETRIES = 400

function readOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function readRawFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function parseServerStartLock(raw: string | null): ServerStartLockRecord | null {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as Partial<ServerStartLockRecord>
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null
    }
    return {
      pid: parsed.pid,
      port: typeof parsed.port === 'string' && parsed.port.trim().length > 0 ? parsed.port : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      processStartTime: readOptionalString(parsed.processStartTime),
      bootId: readOptionalString(parsed.bootId),
      token: readOptionalString(parsed.token),
    }
  } catch {
    return null
  }
}

/**
 * Reads the start time of `pid` (field 22 of `/proc/<pid>/stat`). The command name
 * in field 2 may contain spaces or parentheses, so only the text after the last `)`
 * is split. Returns `null` when the platform has no `/proc` (macOS, Windows) or the
 * entry cannot be read or parsed.
 */
export function readProcessStartTime(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const commandEnd = stat.lastIndexOf(')')
    if (commandEnd < 0) return null
    const fields = stat.slice(commandEnd + 1).trim().split(/\s+/)
    const startTime = fields[STAT_START_TIME_FIELD - STAT_FIRST_FIELD_AFTER_COMMAND]
    return startTime && /^\d+$/.test(startTime) ? startTime : null
  } catch {
    return null
  }
}

function readBootId(): string | null {
  try {
    return readOptionalString(fs.readFileSync(BOOT_ID_PATH, 'utf8'))
  } catch {
    return null
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * A lock is held only while the process that wrote it is still running. A live pid
 * alone is not enough: the lock file can survive a container restart while
 * pid numbering starts again, so the recorded pid soon
 * belongs to an unrelated process. When the lock carries the boot id and the
 * process start time, both must still match. When either side cannot be read
 * (old lock format, no `/proc`), the pid check alone decides, as before.
 */
function isLockOwnerAlive(lock: ServerStartLockRecord): boolean {
  if (!isProcessAlive(lock.pid)) return false

  if (lock.bootId) {
    const currentBootId = readBootId()
    if (currentBootId && currentBootId !== lock.bootId) return false
  }

  if (lock.processStartTime) {
    const currentStartTime = readProcessStartTime(lock.pid)
    if (currentStartTime && currentStartTime !== lock.processStartTime) return false
  }

  return true
}

/**
 * Treats a record written by this very pid as dead: this process never holds a
 * lock or a takeover guard while it inspects one, so a matching pid can only come
 * from a previous run (pid numbering restarts with the container).
 */
function isHeldByAnotherLiveProcess(record: ServerStartLockRecord | null): record is ServerStartLockRecord {
  return record !== null && record.pid !== process.pid && isLockOwnerAlive(record)
}

/**
 * Creates `target` with `content` only if it does not exist yet. The content is
 * written to a private temporary file first and hard-linked into place, so other
 * processes never observe a half-written file. Returns `false` when `target`
 * already exists.
 */
function publishExclusive(target: string, content: string): boolean {
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx' })
  try {
    fs.linkSync(tempPath, target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    fs.rmSync(tempPath, { force: true })
  }
}

const TEMP_FILE_OWNER_PATTERN = /\.(\d+)\.[0-9a-f-]{36}\.tmp$/

/**
 * Removes temporary files that `publishExclusive` left behind for the lock and its
 * takeover guards when the writing process was killed between writing and removing
 * them. Files of a live process are kept: they may belong to a running contender.
 */
function removeOrphanedTempFiles(lockPath: string): void {
  const lockDir = path.dirname(lockPath)
  const prefix = `${path.basename(lockPath)}.`
  for (const entry of fs.readdirSync(lockDir)) {
    if (!entry.startsWith(prefix)) continue
    const match = TEMP_FILE_OWNER_PATTERN.exec(entry)
    if (!match) continue
    const ownerPid = Number(match[1])
    if (ownerPid !== process.pid && isProcessAlive(ownerPid)) continue
    fs.rmSync(path.join(lockDir, entry), { force: true })
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Removes the stale lock generation `staleRaw` unless another process has already
 * replaced it. Several starts can inspect the same stale lock at once, and a plain
 * unlink would let a late one delete the lock a faster one has just written. Only
 * the process that exclusively creates the takeover guard for this generation may
 * remove it, and it re-reads the lock under the guard first. A guard left behind
 * by a process that died mid-takeover is skipped in favour of the next slot.
 *
 * Returns `false` when a live process holds the guard and the caller must retry.
 */
function removeStaleGeneration(lockPath: string, staleRaw: string, ownRaw: string): boolean {
  const generation = createHash('sha256').update(staleRaw).digest('hex').slice(0, 16)
  const skippedGuards: string[] = []
  let ownedGuard: string | null = null
  try {
    for (let slot = 0; ; slot += 1) {
      const guardPath = `${lockPath}.${generation}.${slot}.takeover`
      if (publishExclusive(guardPath, ownRaw)) {
        ownedGuard = guardPath
        break
      }
      const guardRaw = readRawFile(guardPath)
      if (guardRaw === null || isHeldByAnotherLiveProcess(parseServerStartLock(guardRaw))) return false
      skippedGuards.push(guardPath)
    }
    if (readRawFile(lockPath) === staleRaw) {
      fs.rmSync(lockPath, { force: true })
    }
    for (const guardPath of skippedGuards) fs.rmSync(guardPath, { force: true })
    return true
  } finally {
    if (ownedGuard !== null) fs.rmSync(ownedGuard, { force: true })
  }
}

export function getServerStartLockPath(appDir: string): string {
  const lockPath = process.env.OM_SERVER_START_LOCK_PATH
  if (!lockPath) return path.join(appDir, '.mercato', 'server-start.lock')
  const fileName = path.basename(lockPath)
  if (
    lockPath !== lockPath.trim()
    || !path.isAbsolute(lockPath)
    || path.normalize(lockPath).endsWith(path.sep)
    || fileName === '.'
    || fileName === '..'
  ) {
    throw new Error('[server] OM_SERVER_START_LOCK_PATH must be an absolute file path.')
  }
  const existingTarget = fs.lstatSync(lockPath, { throwIfNoEntry: false })
  if (existingTarget && !existingTarget.isFile()) {
    throw new Error('[server] OM_SERVER_START_LOCK_PATH must point to a regular file.')
  }
  return lockPath
}

export function acquireServerStartLock(
  appDir: string,
  options: { port?: string | null } = {},
): ServerStartLockHandle {
  const lockPath = getServerStartLockPath(appDir)
  const lockRecord: ServerStartLockRecord = {
    pid: process.pid,
    port: typeof options.port === 'string' && options.port.trim().length > 0 ? options.port.trim() : null,
    startedAt: new Date().toISOString(),
    processStartTime: readProcessStartTime(process.pid),
    bootId: readBootId(),
    token: randomUUID(),
  }
  const ownRaw = JSON.stringify(lockRecord)

  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  removeOrphanedTempFiles(lockPath)

  for (let attempt = 0; !publishExclusive(lockPath, ownRaw); attempt += 1) {
    const existingRaw = readRawFile(lockPath)
    if (existingRaw !== null) {
      const existingLock = parseServerStartLock(existingRaw)
      if (isHeldByAnotherLiveProcess(existingLock)) {
        const portSuffix = existingLock.port ? ` on port ${existingLock.port}` : ''
        throw new Error(
          `[server] Another Open Mercato production server is already running for ${appDir} (pid ${existingLock.pid}${portSuffix}). Stop it before starting another instance.`,
        )
      }

      if (removeStaleGeneration(lockPath, existingRaw, ownRaw)) continue
    }

    if (attempt >= MAX_LOCK_RETRIES) {
      const reason = existingRaw === null
        ? `Cannot read the server start lock at ${lockPath} after repeated attempts. Check the lock path before trying again.`
        : `Another process is still replacing the stale server start lock for ${appDir}. Try again.`
      throw new Error(`[server] ${reason}`)
    }
    sleepSync(TAKEOVER_BUSY_WAIT_MS)
  }

  let released = false
  const release = () => {
    if (released) return
    released = true

    // Compare the token, not the pid: after a takeover the file belongs to
    // another process even if it reuses this pid in a later container run.
    const currentLock = parseServerStartLock(readRawFile(lockPath))
    if (currentLock?.token === lockRecord.token) {
      fs.rmSync(lockPath, { force: true })
    }
  }

  process.once('exit', release)

  return {
    lockPath,
    release,
  }
}
