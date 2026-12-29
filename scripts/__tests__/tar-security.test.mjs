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
  return version.startsWith('8.') && compareSemver(version, '8.1.6') < 0
}

test('GHSA-q6pp-gp3x-fc7h / GHSA-qxp6-2fh7-hvwj / GHSA-2h56-6pjq-xv8m: resolved tar 8.x is 8.1.6 or later', () => {
  assert.ok(
    compareSemver(tarPackage.version, '8.1.6') >= 0,
    `tar ${tarPackage.version} is still in the GHSA-q6pp-gp3x-fc7h / GHSA-qxp6-2fh7-hvwj / GHSA-2h56-6pjq-xv8m affected range`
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
