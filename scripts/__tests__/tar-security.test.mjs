import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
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

function lockfileVersions(packageName) {
  const lockfile = fs.readFileSync(path.join(repositoryRoot, 'yarn.lock'), 'utf8')
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerRe = new RegExp(`^"?${escaped}@npm:`)
  const versions = []
  for (const block of lockfile.split(/\r?\n\r?\n/)) {
    if (!headerRe.test(block)) continue
    const match = block.match(/^\s+version:\s+([^\s]+)/m)
    if (match) versions.push(match[1])
  }
  return versions
}

test('Dependabot #666-#670, #676, and #790: resolved tar is 8.2.2 or later', () => {
  assert.ok(
    compareSemver(tarPackage.version, '8.2.2') >= 0,
    `tar ${tarPackage.version} is still below the 8.2.2 patch required by GHSA-qm2x-gh7j-rqqf, GHSA-5mp5-f8vr-fwgg, GHSA-p4w4-63wp-74wq, GHSA-844h-fxvq-x544, GHSA-8282-h5g3-523j, GHSA-q375-c72j-q2hj, and GHSA-h4px-73qx-fmc4`
  )
  const versions = lockfileVersions('tar')
  assert.ok(versions.length > 0, 'yarn.lock must resolve tar')
  for (const version of versions) {
    assert.ok(
      compareSemver(version, '8.2.2') >= 0,
      `yarn.lock still resolves tar@${version}`
    )
  }
})

test('node-gyp 13.2.0 or later extracts Node headers through tar 8 input', () => {
  assert.ok(
    compareSemver(nodeGypPackage.version, '13.2.0') >= 0,
    `node-gyp ${nodeGypPackage.version} still uses the tar 7 stream extract API that tar 8 rejects`
  )
  const versions = lockfileVersions('node-gyp')
  assert.ok(versions.length > 0, 'yarn.lock must resolve node-gyp')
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

test('tar 8.2.2 create and extract round-trip a regular file', async () => {
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-roundtrip-'))
  try {
    const sourceDirectory = path.join(fixtureDirectory, 'src')
    const extractDirectory = path.join(fixtureDirectory, 'out')
    fs.mkdirSync(sourceDirectory)
    fs.mkdirSync(extractDirectory)
    fs.writeFileSync(path.join(sourceDirectory, 'payload.txt'), 'payload\n')
    const archivePath = path.join(fixtureDirectory, 'payload.tar')
    await tar.create({ gzip: false, file: archivePath, cwd: sourceDirectory }, ['payload.txt'])
    await tar.extract({ file: archivePath, cwd: extractDirectory })
    assert.equal(fs.readFileSync(path.join(extractDirectory, 'payload.txt'), 'utf8'), 'payload\n')
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})
