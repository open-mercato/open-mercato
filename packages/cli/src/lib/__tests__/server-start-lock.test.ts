import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  acquireServerStartLock,
  getServerStartLockPath,
  readProcessStartTime,
} from '../server-start-lock'

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id'
const CURRENT_BOOT_ID = '6f1c2a7e-0b3d-4c58-9a51-2f7e8d4b1c90'
const hasProcFs = fs.existsSync(`/proc/${process.pid}/stat`)

function buildStatLine(pid: number, startTime: string, command = 'node'): string {
  const fieldsBeforeStartTime = ['S', ...Array.from({ length: 18 }, () => '0')]
  return `${pid} (${command}) ${[...fieldsBeforeStartTime, startTime, '1024', '256'].join(' ')}\n`
}

function mockProcFs(entries: Record<string, string>) {
  const realReadFileSync = fs.readFileSync
  return jest.spyOn(fs, 'readFileSync').mockImplementation(((
    file: fs.PathOrFileDescriptor,
    options?: Parameters<typeof fs.readFileSync>[1],
  ) => {
    if (typeof file === 'string' && file.startsWith('/proc/')) {
      const content = entries[file]
      if (content === undefined) {
        const missing = new Error(`ENOENT: no such file or directory, open '${file}'`) as NodeJS.ErrnoException
        missing.code = 'ENOENT'
        throw missing
      }
      return content
    }
    return realReadFileSync(file, options)
  }) as typeof fs.readFileSync)
}

function writeLock(lockPath: string, record: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify(record))
}

const LOCK_MODULE_PATH = path.resolve(__dirname, '../server-start-lock.ts')

// Runs acquireServerStartLock in a separate Node process. The "late" contender
// pauses right after it has inspected the stale lock, at the first step that
// could remove it (claiming the takeover guard, or deleting the lock file), and
// waits for the `late-resume` marker. Each contender reports `acquired` or
// `refused` and stays alive, holding what it got, until the `exit` marker.
const CONTENDER_SCRIPT = `
import fs from 'node:fs'
import path from 'node:path'

const [modulePath, appDir, role, syncDir, lockPath] = process.argv.slice(2)
const marker = (name) => path.join(syncDir, name)
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const waitFor = (name) => { while (!fs.existsSync(marker(name))) sleep(5) }

if (role === 'late') {
  const realLinkSync = fs.linkSync
  const realRmSync = fs.rmSync
  let paused = false
  const pause = () => {
    if (paused) return
    paused = true
    fs.writeFileSync(marker('late-paused'), '')
    waitFor('late-resume')
  }
  fs.linkSync = (source, target) => {
    if (String(target).endsWith('.takeover')) pause()
    return realLinkSync(source, target)
  }
  fs.rmSync = (target, options) => {
    if (String(target) === lockPath) pause()
    return realRmSync(target, options)
  }
}

const { acquireServerStartLock } = await import(modulePath)
let result
try {
  acquireServerStartLock(appDir, { port: role })
  result = 'acquired'
} catch (error) {
  result = 'refused: ' + error.message
}
const resultPath = marker(role + '-result')
fs.writeFileSync(resultPath + '.tmp', result)
fs.renameSync(resultPath + '.tmp', resultPath)
waitFor('exit')
`

async function waitForFile(filePath: string, timeoutMs = 15000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${filePath}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return fs.readFileSync(filePath, 'utf8')
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => child.once('exit', () => resolve()))
}

describe('server start lock', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercato-server-lock-'))
    jest.replaceProperty(process, 'env', { ...process.env })
    delete process.env.OM_SERVER_START_LOCK_PATH
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('creates and removes the lock for the current process', () => {
    const handle = acquireServerStartLock(tempDir, { port: '5001' })
    const lockPath = path.join(tempDir, '.mercato', 'server-start.lock')

    expect(handle.lockPath).toBe(lockPath)
    expect(fs.existsSync(lockPath)).toBe(true)
    const raw = fs.readFileSync(lockPath, 'utf8')
    expect(raw).toContain(`"pid":${process.pid}`)
    expect(raw).toContain('"port":"5001"')

    handle.release()

    expect(fs.existsSync(lockPath)).toBe(false)
  })

  it('uses the default lock path when the override is empty', () => {
    process.env.OM_SERVER_START_LOCK_PATH = ''

    expect(getServerStartLockPath(tempDir)).toBe(path.join(tempDir, '.mercato', 'server-start.lock'))
  })

  it('rejects a relative lock path before creating files', () => {
    process.env.OM_SERVER_START_LOCK_PATH = 'run/mercato.lock'

    expect(() => acquireServerStartLock(tempDir)).toThrow('OM_SERVER_START_LOCK_PATH must be an absolute file path')
    expect(fs.readdirSync(tempDir)).toEqual([])
  })

  it('rejects directory-like overrides and surrounding whitespace before creating files', () => {
    process.env.OM_SERVER_START_LOCK_PATH = path.parse(tempDir).root
    expect(() => getServerStartLockPath(tempDir)).toThrow('OM_SERVER_START_LOCK_PATH must be an absolute file path')

    const invalidPaths = [
      `${tempDir}${path.sep}`,
      `${tempDir}${path.sep}.`,
      `${tempDir}${path.sep}missing${path.sep}`,
      `${path.join(tempDir, 'server-start.lock')} `,
    ]

    for (const lockPath of invalidPaths) {
      process.env.OM_SERVER_START_LOCK_PATH = lockPath
      expect(() => acquireServerStartLock(tempDir)).toThrow('OM_SERVER_START_LOCK_PATH must be an absolute file path')
      expect(fs.readdirSync(tempDir)).toEqual([])
    }
  })

  it('rejects an existing directory and a link to it as lock targets', () => {
    const directory = path.join(tempDir, 'directory')
    const link = path.join(tempDir, 'link')
    fs.mkdirSync(directory)
    fs.symlinkSync(directory, link, 'junction')

    for (const lockPath of [directory, link]) {
      process.env.OM_SERVER_START_LOCK_PATH = lockPath
      expect(() => acquireServerStartLock(tempDir)).toThrow('OM_SERVER_START_LOCK_PATH must point to a regular file')
      expect(fs.readdirSync(tempDir).sort()).toEqual(['directory', 'link'])
    }
  })

  it('backs off and stops when exclusive publication keeps failing but the lock cannot be read', () => {
    const lockPath = getServerStartLockPath(tempDir)
    const conflict = Object.assign(new Error('lock already exists'), { code: 'EEXIST' })
    const linkSpy = jest.spyOn(fs, 'linkSync').mockImplementation(() => {
      if (linkSpy.mock.calls.length > 401) throw new Error('mock retry limit exceeded')
      throw conflict
    })
    const waitSpy = jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out')

    expect(() => acquireServerStartLock(tempDir)).toThrow(
      `Cannot read the server start lock at ${lockPath} after repeated attempts.`,
    )
    expect(linkSpy).toHaveBeenCalledTimes(401)
    expect(waitSpy).toHaveBeenCalledTimes(400)
    expect(fs.readdirSync(path.dirname(lockPath))).toEqual([])
  })

  it('acquires the lock if a competing lock disappears before it can be read', () => {
    const conflict = Object.assign(new Error('lock already exists'), { code: 'EEXIST' })
    jest.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw conflict
    })
    const waitSpy = jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out')

    const handle = acquireServerStartLock(tempDir)
    try {
      expect(waitSpy).toHaveBeenCalledTimes(1)
      expect(JSON.parse(fs.readFileSync(handle.lockPath, 'utf8')).pid).toBe(process.pid)
    } finally {
      handle.release()
    }

    expect(fs.readdirSync(path.dirname(handle.lockPath))).toEqual([])
  })

  it('removes temporary lock files left by killed processes and keeps those of live ones', () => {
    const lockPath = getServerStartLockPath(tempDir)
    const lockDir = path.dirname(lockPath)
    fs.mkdirSync(lockDir, { recursive: true })
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const deadLockTemp = `server-start.lock.999999.${uuid}.tmp`
    const deadGuardTemp = `server-start.lock.0123456789abcdef.0.takeover.999999.${uuid}.tmp`
    const liveLockTemp = `server-start.lock.${process.ppid}.${uuid}.tmp`
    const unrelated = 'notes.999999.tmp'
    for (const name of [deadLockTemp, deadGuardTemp, liveLockTemp, unrelated]) {
      fs.writeFileSync(path.join(lockDir, name), '{}')
    }

    const handle = acquireServerStartLock(tempDir)
    try {
      expect(fs.readdirSync(lockDir).sort()).toEqual([liveLockTemp, unrelated, 'server-start.lock'].sort())
    } finally {
      handle.release()
    }
  })

  it('replaces a stale lock file', () => {
    const lockPath = getServerStartLockPath(tempDir)
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: 999999,
      port: '5001',
      startedAt: new Date(0).toISOString(),
    }))

    const handle = acquireServerStartLock(tempDir, { port: '5002' })

    const raw = fs.readFileSync(lockPath, 'utf8')
    expect(raw).toContain(`"pid":${process.pid}`)
    expect(raw).toContain('"port":"5002"')

    handle.release()
  })

  it('refuses to replace a live foreign lock', () => {
    const lockPath = getServerStartLockPath(tempDir)
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: process.ppid,
      port: '5001',
      startedAt: new Date().toISOString(),
    }))

    expect(() => acquireServerStartLock(tempDir, { port: '5002' })).toThrow(
      `Another Open Mercato production server is already running for ${tempDir}`,
    )
  })

  it('takes over a lock whose pid now belongs to an unrelated process', () => {
    mockProcFs({
      [BOOT_ID_PATH]: `${CURRENT_BOOT_ID}\n`,
      [`/proc/${process.pid}/stat`]: buildStatLine(process.pid, '90210'),
      [`/proc/${process.ppid}/stat`]: buildStatLine(process.ppid, '4321', 'sh'),
    })
    const lockPath = getServerStartLockPath(tempDir)
    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
      processStartTime: '1234',
      bootId: CURRENT_BOOT_ID,
    })

    const handle = acquireServerStartLock(tempDir, { port: '3000' })

    const written = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    expect(written).toMatchObject({
      pid: process.pid,
      port: '3000',
      processStartTime: '90210',
      bootId: CURRENT_BOOT_ID,
    })

    handle.release()
  })

  it('refuses a lock whose owner is still the same running process', () => {
    mockProcFs({
      [BOOT_ID_PATH]: `${CURRENT_BOOT_ID}\n`,
      [`/proc/${process.pid}/stat`]: buildStatLine(process.pid, '90210'),
      [`/proc/${process.ppid}/stat`]: buildStatLine(process.ppid, '1234'),
    })
    const lockPath = getServerStartLockPath(tempDir)
    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
      processStartTime: '1234',
      bootId: CURRENT_BOOT_ID,
    })

    expect(() => acquireServerStartLock(tempDir, { port: '3000' })).toThrow(
      `Another Open Mercato production server is already running for ${tempDir} (pid ${process.ppid} on port 3000)`,
    )
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.ppid)
  })

  it('takes over a lock written before a reboot', () => {
    mockProcFs({
      [BOOT_ID_PATH]: `${CURRENT_BOOT_ID}\n`,
      [`/proc/${process.pid}/stat`]: buildStatLine(process.pid, '90210'),
      [`/proc/${process.ppid}/stat`]: buildStatLine(process.ppid, '1234'),
    })
    const lockPath = getServerStartLockPath(tempDir)
    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
      processStartTime: '1234',
      bootId: 'a-previous-boot',
    })

    const handle = acquireServerStartLock(tempDir, { port: '3000' })

    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.pid)
    handle.release()
  })

  it('keeps refusing a live pid from a lock written by an older version', () => {
    mockProcFs({
      [BOOT_ID_PATH]: `${CURRENT_BOOT_ID}\n`,
      [`/proc/${process.pid}/stat`]: buildStatLine(process.pid, '90210'),
      [`/proc/${process.ppid}/stat`]: buildStatLine(process.ppid, '4321'),
    })
    const lockPath = getServerStartLockPath(tempDir)
    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
    })

    expect(() => acquireServerStartLock(tempDir, { port: '3000' })).toThrow(
      `Another Open Mercato production server is already running for ${tempDir}`,
    )
  })

  it('falls back to the pid check where /proc is unavailable', () => {
    mockProcFs({})
    const lockPath = getServerStartLockPath(tempDir)
    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
      processStartTime: '1234',
      bootId: CURRENT_BOOT_ID,
    })

    expect(() => acquireServerStartLock(tempDir, { port: '3000' })).toThrow(
      `Another Open Mercato production server is already running for ${tempDir}`,
    )

    fs.rmSync(lockPath)
    const handle = acquireServerStartLock(tempDir, { port: '3000' })
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({
      pid: process.pid,
      processStartTime: null,
      bootId: null,
    })
    handle.release()
  })

  it('reads the start time when the command name contains spaces and parentheses', () => {
    mockProcFs({
      '/proc/4242/stat': buildStatLine(4242, '777001', 'node (server) 9 S'),
      '/proc/4243/stat': '4243 (broken',
    })

    expect(readProcessStartTime(4242)).toBe('777001')
    expect(readProcessStartTime(4243)).toBeNull()
    expect(readProcessStartTime(4244)).toBeNull()
  })

  ;(hasProcFs ? it : it.skip)('identifies the real lock owner through /proc', () => {
    const parentStartTime = readProcessStartTime(process.ppid)
    expect(parentStartTime).toMatch(/^\d+$/)
    const lockPath = getServerStartLockPath(tempDir)
    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
      processStartTime: parentStartTime,
    })

    expect(() => acquireServerStartLock(tempDir, { port: '3000' })).toThrow(
      `Another Open Mercato production server is already running for ${tempDir}`,
    )

    writeLock(lockPath, {
      pid: process.ppid,
      port: '3000',
      startedAt: new Date().toISOString(),
      processStartTime: `${parentStartTime}1`,
    })
    const handle = acquireServerStartLock(tempDir, { port: '3000' })
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).processStartTime).toBe(readProcessStartTime(process.pid))
    handle.release()
  })

  it('does not let an old owner release a lock that has been taken over', () => {
    const handle = acquireServerStartLock(tempDir, { port: '3000' })
    const lockPath = handle.lockPath
    const winner = {
      pid: process.pid,
      port: '3001',
      startedAt: new Date().toISOString(),
      token: 'winner-token',
    }
    writeLock(lockPath, winner)

    handle.release()

    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject(winner)
  })

  it('waits for a live takeover in progress and then refuses the new owner', () => {
    const lockPath = getServerStartLockPath(tempDir)
    const staleRaw = JSON.stringify({ pid: 999999, port: '3000', startedAt: new Date(0).toISOString() })
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.writeFileSync(lockPath, staleRaw)

    // Another live process holds the takeover guard of this generation. While it
    // holds it, this process must neither remove the stale lock nor claim a guard
    // slot of its own. Once the holder has written its lock, this process refuses.
    const realLinkSync = fs.linkSync
    let guardAttempts = 0
    jest.spyOn(fs, 'linkSync').mockImplementation(((source: fs.PathLike, target: fs.PathLike) => {
      if (String(target).endsWith('.takeover')) {
        guardAttempts += 1
        if (guardAttempts === 1) {
          realLinkSync(source, target)
          fs.writeFileSync(String(target), JSON.stringify({ pid: process.ppid, port: '3001', startedAt: '' }))
          const busy = new Error('EEXIST') as NodeJS.ErrnoException
          busy.code = 'EEXIST'
          throw busy
        }
      }
      return realLinkSync(source, target)
    }) as typeof fs.linkSync)
    const realRmSync = fs.rmSync
    let finishedForeignTakeover = false
    jest.spyOn(global.Atomics, 'wait').mockImplementation(() => {
      if (!finishedForeignTakeover) {
        finishedForeignTakeover = true
        expect(fs.readFileSync(lockPath, 'utf8')).toBe(staleRaw)
        realRmSync(lockPath)
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, port: '3001', startedAt: '' }))
        for (const entry of fs.readdirSync(path.dirname(lockPath))) {
          if (entry.endsWith('.takeover')) realRmSync(path.join(path.dirname(lockPath), entry))
        }
      }
      return 'timed-out'
    })

    expect(() => acquireServerStartLock(tempDir, { port: '3000' })).toThrow(
      `Another Open Mercato production server is already running for ${tempDir} (pid ${process.ppid} on port 3001)`,
    )
    expect(guardAttempts).toBe(1)
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).port).toBe('3001')
  })

  it('skips a takeover guard left behind by a process that died mid-takeover', () => {
    const lockPath = getServerStartLockPath(tempDir)
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, port: '3000', startedAt: new Date(0).toISOString() }))
    const realLinkSync = fs.linkSync
    let plantedDeadGuard = false
    jest.spyOn(fs, 'linkSync').mockImplementation(((source: fs.PathLike, target: fs.PathLike) => {
      if (!plantedDeadGuard && String(target).endsWith('.0.takeover')) {
        plantedDeadGuard = true
        fs.writeFileSync(String(target), JSON.stringify({ pid: 999998, port: null, startedAt: '' }))
      }
      return realLinkSync(source, target)
    }) as typeof fs.linkSync)

    const handle = acquireServerStartLock(tempDir, { port: '3000' })

    expect(plantedDeadGuard).toBe(true)
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.pid)
    handle.release()
    expect(fs.readdirSync(path.dirname(lockPath))).toEqual([])
  })

  it('preserves a live takeover guard when reading it fails', () => {
    const lockPath = getServerStartLockPath(tempDir)
    const staleLock = { pid: 999999, port: '3000', startedAt: new Date(0).toISOString() }
    writeLock(lockPath, staleLock)

    const generation = createHash('sha256').update(JSON.stringify(staleLock)).digest('hex').slice(0, 16)
    const guardPath = `${lockPath}.${generation}.0.takeover`
    const liveGuard = { pid: process.ppid, port: null, startedAt: '' }
    writeLock(guardPath, liveGuard)

    const readError = Object.assign(new Error('takeover guard read failed'), { code: 'EIO' })
    const realReadFileSync = fs.readFileSync
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(((
      filePath: fs.PathOrFileDescriptor,
      options?: Parameters<typeof fs.readFileSync>[1],
    ) => {
      if (filePath === guardPath) throw readError
      return realReadFileSync(filePath, options)
    }) as typeof fs.readFileSync)

    expect(() => acquireServerStartLock(tempDir)).toThrow(readError)
    readSpy.mockRestore()
    expect(JSON.parse(fs.readFileSync(guardPath, 'utf8'))).toEqual(liveGuard)
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toEqual(staleLock)
  })

  it.each(['default', 'configured'])('lets exactly one of two processes recover the same stale %s lock', async (location) => {
    const scriptPath = path.join(tempDir, 'contender.mjs')
    fs.writeFileSync(scriptPath, CONTENDER_SCRIPT)
    const env = { ...process.env }
    delete env.NODE_OPTIONS

    for (let trial = 0; trial < 10; trial += 1) {
      const appDir = path.join(tempDir, `app-${trial}`)
      const syncDir = path.join(tempDir, `sync-${trial}`)
      fs.mkdirSync(syncDir, { recursive: true })
      const lockPath = location === 'configured'
        ? path.join(tempDir, `runtime-${trial}`, 'mercato.lock')
        : getServerStartLockPath(appDir)
      if (location === 'configured') env.OM_SERVER_START_LOCK_PATH = lockPath
      writeLock(lockPath, { pid: 999999, port: '3000', startedAt: new Date(0).toISOString() })

      const startContender = (role: 'early' | 'late') =>
        spawn(process.execPath, [scriptPath, LOCK_MODULE_PATH, appDir, role, syncDir, lockPath], {
          env,
          stdio: ['ignore', 'ignore', 'inherit'],
        })

      const late = startContender('late')
      let early: ChildProcess | null = null
      try {
        await waitForFile(path.join(syncDir, 'late-paused'))
        early = startContender('early')
        expect(await waitForFile(path.join(syncDir, 'early-result'))).toBe('acquired')

        fs.writeFileSync(path.join(syncDir, 'late-resume'), '')
        expect(await waitForFile(path.join(syncDir, 'late-result'))).toContain(
          `refused: [server] Another Open Mercato production server is already running for ${appDir} (pid ${early.pid} on port early)`,
        )
        expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: early.pid, port: 'early' })
      } finally {
        fs.writeFileSync(path.join(syncDir, 'late-resume'), '')
        fs.writeFileSync(path.join(syncDir, 'exit'), '')
        await Promise.all([waitForExit(late), early ? waitForExit(early) : Promise.resolve()])
      }

      expect(fs.readdirSync(path.dirname(lockPath))).toEqual([])
    }
  }, 120000)
})
