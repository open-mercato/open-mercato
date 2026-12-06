import { spawn, type ChildProcess } from 'node:child_process'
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
    if (file === cachePath && operation !== 'interrupt') pause()
    return snapshot
  }
  const rename = fs.renameSync
  fs.renameSync = (source, target) => {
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

async function startPausedWriter(operation: 'set' | 'expire' | 'interrupt') {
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
