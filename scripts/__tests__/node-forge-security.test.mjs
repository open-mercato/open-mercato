import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const consumerRequire = createRequire(require.resolve('@parse/node-apn'))
const forge = consumerRequire('node-forge')
const forgePackage = consumerRequire('node-forge/package.json')

function createClient(errors = []) {
  return forge.tls.createConnection({
    server: false,
    connected() {},
    tlsDataReady() {},
    dataReady() {},
    closed() {},
    error(connection, error) { errors.push(error) },
  })
}

function compareSemver(left, right) {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] > rightParts[index]) return 1
    if (leftParts[index] < rightParts[index]) return -1
  }
  return 0
}

test('GHSA-9qhm-wq3j-j774: resolved node-forge is 1.5.0 or later', () => {
  assert.ok(
    compareSemver(forgePackage.version, '1.5.0') >= 0,
    `node-forge ${forgePackage.version} is still in the GHSA-9qhm-wq3j-j774 affected range`
  )
})

test('GHSA-9qhm-wq3j-j774: a fresh resolve of the security pin succeeds under the 5-day age gate', () => {
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const rootPackage = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'))
  const rootYarnrc = fs.readFileSync(path.join(repositoryRoot, '.yarnrc.yml'), 'utf8')
  const yarnrc = fs.readFileSync(path.join(repositoryRoot, 'packages/create-app/template/.yarnrc.yml.template'), 'utf8')
    .replace('{{REGISTRY_CONFIG}}', '')
  for (const [label, contents] of [['.yarnrc.yml', rootYarnrc], ['packages/create-app/template/.yarnrc.yml.template', yarnrc]]) {
    assert.doesNotMatch(
      contents,
      /^\s*-\s*["']?node-forge["']?\s*$/m,
      `${label} must not preapprove unversioned "node-forge"; pin any temporary exemption to an exact version`
    )
  }
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-forge-age-gate-'))
  try {
    fs.writeFileSync(path.join(fixtureDirectory, 'package.json'), `${JSON.stringify({
      name: 'node-forge-age-gate-consumer',
      private: true,
      packageManager: rootPackage.packageManager,
      dependencies: { 'node-forge': '1.3.1' },
      resolutions: { 'node-forge': '1.5.0' },
    }, null, 2)}\n`)
    fs.writeFileSync(path.join(fixtureDirectory, '.yarnrc.yml'), yarnrc)
    const install = spawnSync('yarn', ['install', '--mode=skip-build'], {
      cwd: fixtureDirectory,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: '1',
        FORCE_COLOR: '0',
        YARN_ENABLE_COLORS: '0',
        YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
      },
      timeout: 60_000,
    })
    assert.equal(
      install.status,
      0,
      `fresh scaffold resolve of node-forge@1.5.0 must pass the 5-day age gate\n${install.stdout}\n${install.stderr}`
    )
    const installed = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'node_modules/node-forge/package.json'), 'utf8'))
    assert.equal(installed.version, '1.5.0')
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})

test('GHSA-9qhm-wq3j-j774: default HTTP verify matches subjectAltName before commonName', () => {
  const httpSource = fs.readFileSync(consumerRequire.resolve('node-forge/lib/http'), 'utf8')
  assert.match(httpSource, /_matchesHost/)
  assert.match(httpSource, /subjectAltName/)
  assert.match(httpSource, /_defaultCertificateVerify/)
  assert.match(
    httpSource,
    /if\(!_matchesHost\(certs\[0\], client\.url\.hostname\)\)/,
    'default HTTP verify must compare the URL host with the certificate host names'
  )
})

test('GHSA-j8rw-jp99-435v: TLS records without a client session do not throw', () => {
  const serverHello = forge.util.hexToBytes('160301000402000000')
  const beforeHandshake = createClient()
  assert.doesNotThrow(() => beforeHandshake.process(serverHello))
  const afterClose = createClient()
  afterClose.handshake()
  afterClose.process(forge.util.hexToBytes('15030100020100'))
  assert.doesNotThrow(() => afterClose.process(serverHello))
})

test('GHSA-w4xr-hqv8-ch44: unoffered TLS compression fails through the error callback', () => {
  const errors = []
  const client = createClient(errors)
  client.handshake()
  const body = forge.util.createBuffer()
  body.putBytes('\x03\x01' + '\x00'.repeat(32))
  body.putByte(0)
  body.putBytes('\x00\x2f')
  body.putByte(255)
  const handshake = forge.util.createBuffer()
  handshake.putByte(2)
  handshake.putInt24(body.length())
  handshake.putBuffer(body)
  const record = forge.util.createBuffer()
  record.putBytes('\x16\x03\x01')
  record.putInt16(handshake.length())
  record.putBuffer(handshake)
  assert.doesNotThrow(() => client.process(record.getBytes()))
  assert.equal(errors.length, 1)
  assert.equal(errors[0].alert.description, forge.tls.Alert.Description.illegal_parameter)
})

test('GHSA-6889-vf6x-f3g5: identity keys cannot forge Ed25519 signatures', () => {
  const publicKey = Buffer.alloc(32)
  publicKey[0] = 1
  const signature = Buffer.alloc(64)
  signature[0] = 1
  assert.equal(forge.ed25519.verify({ message: Buffer.from('untrusted message'), publicKey, signature }), false)
  const keyPair = forge.ed25519.generateKeyPair()
  const message = Buffer.from('valid APNs dependency crypto smoke')
  const validSignature = forge.ed25519.sign({ message, privateKey: keyPair.privateKey })
  assert.equal(forge.ed25519.verify({ message, publicKey: keyPair.publicKey, signature: validSignature }), true)
})

test('GHSA-6cv4-p8m7-4r25: adversarial HTTP headers finish within a bounded worker', () => {
  const worker = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
    const assert = require('node:assert/strict')
    const forge = require(${JSON.stringify(consumerRequire.resolve('node-forge'))})
    require(${JSON.stringify(consumerRequire.resolve('node-forge/lib/http'))})
    const response = forge.http.createResponse()
    const value = 'a' + '\\t '.repeat(250000) + 'X'
    assert.equal(response.readHeader(forge.util.createBuffer('HTTP/1.1 200 OK\\r\\nX-Test: ' + value + '\\r\\n\\r\\n')), true)
    assert.equal(response.getField('X-Test'), value)
  `], { timeout: 3000, encoding: 'utf8' })
  assert.ifError(worker.error)
  assert.equal(worker.status, 0, worker.stderr)
})
