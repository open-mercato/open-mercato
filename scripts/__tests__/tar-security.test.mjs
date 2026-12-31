import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const tar = require('tar')
const tarPackage = require('tar/package.json')
const nodeGypPackage = require('node-gyp/package.json')
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function compareSemver(left, right) {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] > rightParts[index]) return 1
    if (leftParts[index] < rightParts[index]) return -1
  }
  return 0
}

function isTarEightBelowPatch(version) {
  return version.startsWith('8.') && compareSemver(version, '8.1.9') < 0
}

function tarHeader(name, type, link = '') {
  const block = Buffer.alloc(512)
  const put = (value, offset, length) => Buffer.from(String(value)).copy(block, offset, 0, length)
  const octal = (value, offset, length) => put(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length)
  put(name, 0, 100)
  octal(type === '5' ? 0o755 : 0o644, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(0, 124, 12)
  octal(1_700_000_000, 136, 12)
  put('        ', 148, 8)
  put(type, 156, 1)
  put(link, 157, 100)
  put('ustar\0', 257, 6)
  put('00', 263, 2)
  let checksum = 0
  for (const byte of block) checksum += byte
  put(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return block
}

test('GHSA-q6pp-gp3x-fc7h / GHSA-qxp6-2fh7-hvwj / GHSA-2h56-6pjq-xv8m / GHSA-4fq2-59rh-c7cw: resolved tar 8.x is 8.1.9 or later', () => {
  assert.ok(
    compareSemver(tarPackage.version, '8.1.9') >= 0,
    `tar ${tarPackage.version} is still in the GHSA-q6pp-gp3x-fc7h / GHSA-qxp6-2fh7-hvwj / GHSA-2h56-6pjq-xv8m / GHSA-4fq2-59rh-c7cw affected range`
  )
  const lockfile = fs.readFileSync(path.join(repositoryRoot, 'yarn.lock'), 'utf8')
  const resolved = [...lockfile.matchAll(/^"?tar@npm:([^"]+)"?:$/gm)].map((match) => match[1])
  assert.ok(resolved.length > 0, 'yarn.lock must resolve tar')
  for (const version of resolved) {
    assert.equal(
      isTarEightBelowPatch(version),
      false,
      `yarn.lock still resolves vulnerable tar@${version}`
    )
  }
})

test('node-gyp 13.2.0 or later extracts Node headers through tar 8 input', () => {
  assert.ok(
    compareSemver(nodeGypPackage.version, '13.2.0') >= 0,
    `node-gyp ${nodeGypPackage.version} still uses the tar 7 stream extract API that tar 8 rejects`
  )
  const lockfile = fs.readFileSync(path.join(repositoryRoot, 'yarn.lock'), 'utf8')
  const resolved = [...lockfile.matchAll(/^"?node-gyp@npm:[^"]*"?:$/gm)]
  assert.ok(resolved.length > 0, 'yarn.lock must resolve node-gyp')
  const versions = [...lockfile.matchAll(/^"?node-gyp@npm:[^"]*"?:\n  version: ([0-9.]+)$/gm)].map((match) => match[1])
  assert.ok(versions.length > 0, 'yarn.lock must record a node-gyp version')
  for (const version of versions) {
    assert.ok(
      compareSemver(version, '13.2.0') >= 0,
      `yarn.lock still resolves node-gyp@${version}, which cannot extract headers with tar 8`
    )
  }
  const installSource = fs.readFileSync(require.resolve('node-gyp/lib/install.js'), 'utf8')
  assert.match(
    installSource,
    /tar\.extract\(\{[\s\S]*?\binput:/,
    'node-gyp must pass the header download to tar.extract() through the input option'
  )
})

test('GHSA-q6pp-gp3x-fc7h: ReadEntry.arrayBuffer() copies a gzip entry body', async () => {
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-arraybuffer-'))
  try {
    const sourceDirectory = path.join(fixtureDirectory, 'src')
    fs.mkdirSync(sourceDirectory)
    const body = 'abc'
    fs.writeFileSync(path.join(sourceDirectory, 'tiny.txt'), body)
    const archivePath = path.join(fixtureDirectory, 'tiny.tgz')
    await tar.create({ gzip: true, file: archivePath, cwd: sourceDirectory }, ['tiny.txt'])

    let observed
    await tar.list({
      file: archivePath,
      onReadEntry: async (entry) => {
        if (entry.path === 'tiny.txt') observed = await entry.arrayBuffer()
      },
    })
    assert.ok(observed, 'gzip archive must yield the tiny.txt entry')
    assert.equal(observed.byteLength, Buffer.byteLength(body))
    assert.equal(Buffer.from(observed).toString('utf8'), body)
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})

test('GHSA-qxp6-2fh7-hvwj: extract() of a gzip stream that fails partway rejects without exiting', async () => {
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-truncated-gzip-'))
  try {
    const sourceDirectory = path.join(fixtureDirectory, 'src')
    const extractDirectory = path.join(fixtureDirectory, 'out')
    fs.mkdirSync(sourceDirectory)
    fs.mkdirSync(extractDirectory)
    fs.writeFileSync(path.join(sourceDirectory, 'payload.txt'), 'payload-'.repeat(4000))
    const archivePath = path.join(fixtureDirectory, 'payload.tar')
    await tar.create({ gzip: false, file: archivePath, cwd: sourceDirectory }, ['payload.txt'])
    const gzipped = gzipSync(fs.readFileSync(archivePath))
    const partialPath = path.join(fixtureDirectory, 'partial.gz')
    fs.writeFileSync(partialPath, gzipped.subarray(0, Math.max(32, gzipped.length - 8)))

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const worker = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
        const fs = require('node:fs')
        const tar = require(${JSON.stringify(require.resolve('tar'))})
        const partial = fs.readFileSync(${JSON.stringify(partialPath)})
        async function* failingGzip() {
          yield partial
          throw new Error('reset')
        }
        tar.x({
          cwd: ${JSON.stringify(extractDirectory)},
          input: failingGzip(),
        }).then(
          () => { console.error('failing gzip extract unexpectedly succeeded'); process.exit(2) },
          () => { process.exit(0) },
        )
      `], { timeout: 10_000, encoding: 'utf8' })
      assert.ifError(worker.error)
      assert.equal(
        worker.status,
        0,
        `failing gzip extract must reject without crashing on attempt ${attempt + 1}\n${worker.stdout}\n${worker.stderr}`
      )
    }
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})

test('GHSA-4fq2-59rh-c7cw: extract() does not create a symlink that resolves outside cwd', async () => {
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-symlink-escape-'))
  try {
    const extractDirectory = path.join(fixtureDirectory, 'out')
    const outsideFile = path.join(fixtureDirectory, 'outside-secret.txt')
    fs.mkdirSync(extractDirectory)
    fs.writeFileSync(outsideFile, 'outside-secret\n')

    const depth = 8
    const directories = []
    let current = 'g0'
    for (let index = 0; index < depth; index += 1) {
      directories.push(current)
      current += `/g${index + 1}`
    }
    const bottom = directories[directories.length - 1]
    const climb = Array(depth).fill('..').join('/')
    const archivePath = path.join(fixtureDirectory, 'escape.tar')
    fs.writeFileSync(archivePath, Buffer.concat([
      ...directories.map((directory) => tarHeader(`${directory}/`, '5')),
      tarHeader(`${bottom}/.\\.`, '2', climb),
      tarHeader(`${bottom}/leak`, '2', `.\\./${'../'.repeat(depth)}outside-secret.txt`),
      Buffer.alloc(1024),
    ]))

    await tar.x({ file: archivePath, cwd: extractDirectory })

    const leakPath = path.join(extractDirectory, bottom, 'leak')
    assert.equal(
      fs.lstatSync(leakPath, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
      false,
      'extract must not create the escaping symlink'
    )
    const pending = [extractDirectory]
    while (pending.length > 0) {
      const directory = pending.pop()
      for (const name of fs.readdirSync(directory)) {
        const absolute = path.join(directory, name)
        const stat = fs.lstatSync(absolute)
        if (stat.isSymbolicLink()) {
          let resolved
          try {
            resolved = fs.realpathSync.native(absolute)
          } catch (error) {
            assert.fail(`symlink ${path.relative(extractDirectory, absolute)} could not be resolved: ${error}`)
          }
          assert.equal(
            resolved === extractDirectory || resolved.startsWith(`${extractDirectory}${path.sep}`),
            true,
            `symlink ${path.relative(extractDirectory, absolute)} resolved outside cwd to ${resolved}`
          )
        } else if (stat.isDirectory()) {
          pending.push(absolute)
        }
      }
    }
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})
