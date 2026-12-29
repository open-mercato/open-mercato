import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildSync } from 'esbuild'
import { createJsonFileStrategy } from '@open-mercato/cache-provider-jsonfile'

const writer = `
  const fs = require('node:fs')
  const [modulePath, cachePath, resumePath, operation] = process.argv.slice(1)
  const { createJsonFileStrategy } = require(modulePath)
  const cache = createJsonFileStrategy(cachePath)
  let paused = false

  function pause() {
    if (paused) return
    paused = true
    process.send('paused')
    const waitCell = new Int32Array(new SharedArrayBuffer(4))
    const deadline = Date.now() + 10000
    while (!fs.existsSync(resumePath)) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting to resume')
      Atomics.wait(waitCell, 0, 0, 10)
    }
  }

  const read = fs.readFileSync
  fs.readFileSync = (file, ...args) => {
    const snapshot = read(file, ...args)
    if (file === cachePath && (operation === 'set' || operation === 'expire')) pause()
    return snapshot
  }
  const rename = fs.renameSync
  fs.renameSync = (source, target) => {
    if (operation === 'prepare' && source.endsWith('.new')) pause()
    if (target === cachePath && operation === 'interrupt') pause()
    rename(source, target)
  }

  const result = operation === 'expire'
    ? cache.get('expired')
    : cache.set('first', 1, { tags: ['first-tag'] })
  result.then(() => process.disconnect()).catch((error) => {
    if (error.code !== 'ENOENT') console.error(error)
    process.exitCode = 1
    process.disconnect()
  })
`

let buildDirectory: string
let directory: string
let cachePath: string
let resumePath: string
let child: ChildProcess | undefined
let childExit: Promise<unknown[]> | undefined

beforeAll(() => {
  buildDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'om-jsonfile-bundle-'))
  const packagesDirectory = path.resolve(__dirname, '../../..')
  buildSync({
    entryPoints: [path.join(packagesDirectory, 'cache-provider-jsonfile/src/index.ts')],
    outfile: path.join(buildDirectory, 'jsonfile.cjs'),
    alias: {
      '@open-mercato/cache-provider-kit/defaults': path.join(packagesDirectory, 'cache-provider-kit/src/defaults.ts'),
      '@open-mercato/cache-provider-kit/patterns': path.join(packagesDirectory, 'cache-provider-kit/src/patterns.ts'),
    },
    bundle: true,
    platform: 'node',
  })
})

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'om-jsonfile-concurrent-')))
  cachePath = path.join(directory, 'cache.json')
  resumePath = path.join(directory, 'resume')
})

afterEach(async () => {
  child?.kill('SIGKILL')
  await childExit
  child = undefined
  childExit = undefined
  fs.rmSync(directory, { recursive: true, force: true })
})

afterAll(() => {
  fs.rmSync(buildDirectory, { recursive: true, force: true })
})

async function startPausedWriter(operation: 'set' | 'expire' | 'interrupt' | 'prepare') {
  child = spawn(process.execPath, ['-e', writer, path.join(buildDirectory, 'jsonfile.cjs'), cachePath, resumePath, operation], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  childExit = once(child, 'exit')
  const [message] = await Promise.race([once(child, 'message'), childExit])
  expect(message).toBe('paused')
}

async function resumeWriter(expectedExit = 0) {
  fs.writeFileSync(resumePath, '')
  await expect(childExit).resolves.toEqual([expectedExit, null])
}

function readSnapshot(): unknown {
  return JSON.parse(fs.readFileSync(cachePath, 'utf8'))
}

it('preserves both successful writes from independent processes', async () => {
  cachePath = path.join(directory, '\u0130.json')
  const cache = createJsonFileStrategy(cachePath)
  await cache.set('seed', 0)
  const alias = path.join(directory, 'i\u0307.json')
  const otherCache = createJsonFileStrategy(fs.existsSync(alias) ? alias : cachePath)

  await startPausedWriter('set')
  const second = otherCache.set('second', 2, { tags: ['second-tag'] })
  await Promise.all([resumeWriter(), second])

  expect(readSnapshot()).toMatchObject({
    entries: { seed: { value: 0 }, first: { value: 1 }, second: { value: 2 } },
    tagIndex: { 'first-tag': ['first'], 'second-tag': ['second'] },
  })
})

it('serializes tag invalidation with a write', async () => {
  const cache = createJsonFileStrategy(cachePath)
  await cache.set('seed', 0, { tags: ['invalidate', 'also-indexed'] })

  await startPausedWriter('set')
  const invalidation = cache.deleteByTags(['invalidate'])
  const [removed] = await Promise.all([invalidation, resumeWriter()])

  expect(removed).toBe(1)
  expect(await cache.keys()).toEqual(['first'])
  expect(readSnapshot()).toEqual({
    entries: { first: expect.objectContaining({ value: 1 }) },
    tagIndex: { 'first-tag': ['first'] },
  })
})

it('rechecks lazy expiry cleanup after a concurrent refresh', async () => {
  const cache = createJsonFileStrategy(cachePath)
  await cache.set('expired', 'old', { ttl: -1, tags: ['old-tag'] })

  await startPausedWriter('expire')
  const refresh = cache.set('expired', 'fresh', { tags: ['new-tag'] })
  await Promise.all([resumeWriter(), refresh])

  expect(await cache.get('expired')).toBe('fresh')
  expect(readSnapshot()).toEqual({
    entries: { expired: expect.objectContaining({ value: 'fresh' }) },
    tagIndex: { 'new-tag': ['expired'] },
  })
})

it('keeps the previous snapshot readable and recovers after an interrupted writer', async () => {
  const cache = createJsonFileStrategy(cachePath)
  await cache.set('seed', 0)
  const previous = fs.readFileSync(cachePath, 'utf8')

  await startPausedWriter('interrupt')
  expect(fs.readFileSync(cachePath, 'utf8')).toBe(previous)
  expect(await cache.get('seed')).toBe(0)
  child?.kill('SIGKILL')
  await expect(childExit).resolves.toEqual([null, 'SIGKILL'])
  expect(fs.readFileSync(cachePath, 'utf8')).toBe(previous)

  await Promise.all([cache.set('second', 2), cache.set('third', 3)])
  expect((await cache.keys()).sort()).toEqual(['second', 'seed', 'third'])
  expect(fs.readdirSync(directory).sort()).toEqual(['.om-json-cache-locks', 'cache.json'])
  expect(fs.readdirSync(path.join(directory, '.om-json-cache-locks'))).toEqual([])
})

it('cleans abandoned lock preparations and preserves a live writer’s fresh artifacts', async () => {
  await startPausedWriter('prepare')
  const lockDirectory = path.join(directory, '.om-json-cache-locks')
  const [candidate] = fs.readdirSync(lockDirectory)
  const [owner] = fs.readdirSync(path.join(lockDirectory, candidate))
  const staging = path.join(directory, `.om-json-cache-${owner}.tmp`)
  expect(fs.statSync(staging).size).toBe(0)
  child?.kill('SIGKILL')
  await expect(childExit).resolves.toEqual([null, 'SIGKILL'])

  const namespace = owner.split('.')[1]
  const liveOwner = `${process.pid}.${namespace}.${randomUUID()}`
  const liveCandidate = path.join(lockDirectory, `.om-json-cache-${liveOwner}.new`)
  const liveMarker = path.join(liveCandidate, liveOwner)
  const liveStaging = path.join(directory, `.om-json-cache-${liveOwner}.tmp`)
  fs.mkdirSync(liveCandidate)
  fs.writeFileSync(liveMarker, '')
  fs.writeFileSync(liveStaging, '', { mode: 0o600 })
  const expired = new Date(Date.now() - 60_000)
  const abandonedStaging = path.join(directory, `.om-json-cache-${process.pid}.unknown.${randomUUID()}.tmp`)
  fs.writeFileSync(abandonedStaging, '', { mode: 0o600 })
  fs.utimesSync(abandonedStaging, expired, expired)
  const emptyCandidate = path.join(lockDirectory, `.om-json-cache-${process.pid}.unknown.${randomUUID()}.new`)
  fs.mkdirSync(emptyCandidate)
  fs.utimesSync(emptyCandidate, expired, expired)
  if (namespace === 'unknown') {
    fs.utimesSync(path.join(lockDirectory, candidate), expired, expired)
    fs.utimesSync(staging, expired, expired)
  }

  const cache = createJsonFileStrategy(cachePath)
  await cache.set('second', 2)

  expect(await cache.get('second')).toBe(2)
  expect(fs.readdirSync(lockDirectory)).toEqual([path.basename(liveCandidate)])
  expect(fs.existsSync(liveMarker)).toBe(true)
  expect(fs.readdirSync(directory).sort()).toEqual(['.om-json-cache-locks', path.basename(liveStaging), 'cache.json'].sort())
})

it('preserves an aged staging file held by a writer to a sibling cache', async () => {
  fs.writeFileSync(cachePath, '{"entries":{},"tagIndex":{}}')
  await startPausedWriter('set')
  const [owner] = fs.readdirSync(path.join(directory, '.om-json-cache-locks', 'cache.json'))
  const staging = path.join(directory, `.om-json-cache-${owner}.tmp`)
  const expired = new Date(Date.now() - 60_000)
  fs.utimesSync(staging, expired, expired)

  const sibling = createJsonFileStrategy(path.join(directory, 'sibling.json'))
  await sibling.set('second', 2)
  await resumeWriter()

  expect(await sibling.get('second')).toBe(2)
  expect(readSnapshot()).toMatchObject({ entries: { first: { value: 1 } } })
})

it('allows a live writer to finish preparing its lock during a sweep', async () => {
  await startPausedWriter('prepare')
  const cache = createJsonFileStrategy(cachePath)
  await cache.set('second', 2)
  await resumeWriter()
  expect(readSnapshot()).toMatchObject({ entries: { first: { value: 1 }, second: { value: 2 } } })
})

it.each([
  ['reading the old snapshot', 'set'],
  ['replacing the cache file', 'interrupt'],
] as const)('fences an expired writer paused before %s', async (_pausePoint, operation) => {
  const cache = createJsonFileStrategy(cachePath)
  await cache.set('seed', 0)
  await startPausedWriter(operation)

  const lockPath = path.join(directory, '.om-json-cache-locks', 'cache.json')
  const [owner] = fs.readdirSync(lockPath)
  const expired = new Date(Date.now() - 60_000)
  fs.utimesSync(path.join(lockPath, owner), expired, expired)

  await cache.set('second', 2)
  await resumeWriter(1)
  expect((await cache.keys()).sort()).toEqual(['second', 'seed'])
})

const posixTest = process.platform === 'win32' ? it.skip : it

posixTest('updates the existing snapshot through a symbolic link and preserves its mode', async () => {
  const targetDirectory = path.join(directory, 'target')
  fs.mkdirSync(path.join(targetDirectory, 'nested'), { recursive: true })
  fs.symlinkSync(path.join(targetDirectory, 'nested'), path.join(directory, 'nested-link'))
  const target = path.join(targetDirectory, 'cache.json')
  fs.writeFileSync(target, '{"entries":{},"tagIndex":{}}', { mode: 0o600 })
  fs.symlinkSync('cache.json', path.join(targetDirectory, 'cache-link'))
  const linkedPath = `${directory}/nested-link/../cache-link`

  const cache = createJsonFileStrategy(linkedPath)
  await cache.set('through-link', 1)

  expect(await createJsonFileStrategy(target).get('through-link')).toBe(1)
  expect(await cache.get('through-link')).toBe(1)
  expect(fs.readlinkSync(path.join(targetDirectory, 'cache-link'))).toBe('cache.json')
  expect(fs.statSync(target).mode & 0o777).toBe(0o600)
})

posixTest('accepts a cache filename at the filesystem length limit', async () => {
  const longPath = path.join(directory, `${'x'.repeat(250)}.json`)
  const cache = createJsonFileStrategy(longPath)
  await cache.set('seed', 0)
  expect(await cache.get('seed')).toBe(0)
})
