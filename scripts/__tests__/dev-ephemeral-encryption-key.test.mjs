import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveEphemeralEncryptionKeyEnv } from '../dev-ephemeral-encryption-key.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const fixedRandom = (size) => Buffer.alloc(size, 0xab)

function tempEnv(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ephemeral-key-'))
  const envPath = path.join(dir, '.env')
  if (content !== null) fs.writeFileSync(envPath, content)
  return envPath
}

test('a keyless developer .env gets a generated key for the stages and the file is never written', () => {
  const content = 'DATABASE_URL=postgres://x\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n'
  const envPath = tempEnv(content)
  assert.deepEqual(resolveEphemeralEncryptionKeyEnv({ envPath, env: {}, randomSource: fixedRandom }), { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'ab'.repeat(32) })
  assert.equal(fs.readFileSync(envPath, 'utf8'), content)
})

test('a key in the file, a legacy key or a key in the environment means nothing is generated', () => {
  assert.deepEqual(resolveEphemeralEncryptionKeyEnv({ envPath: tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=file\n'), env: {}, randomSource: fixedRandom }), {})
  assert.deepEqual(resolveEphemeralEncryptionKeyEnv({ envPath: tempEnv('TENANT_DATA_ENCRYPTION_KEY=legacy\n'), env: {}, randomSource: fixedRandom }), {})
  assert.deepEqual(resolveEphemeralEncryptionKeyEnv({ envPath: tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n'), env: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'env' }, randomSource: fixedRandom }), {})
})

test('a quoted empty key and a missing file count as no key', () => {
  assert.equal(Object.keys(resolveEphemeralEncryptionKeyEnv({ envPath: tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=""\n'), env: {}, randomSource: fixedRandom })).length, 1)
  assert.equal(Object.keys(resolveEphemeralEncryptionKeyEnv({ envPath: tempEnv(null), env: {}, randomSource: fixedRandom })).length, 1)
})

test('dev:ephemeral sets the key in process.env before the initialize stage env is built', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/dev-ephemeral.ts'), 'utf8')
  const keyAt = source.indexOf('Object.assign(process.env, resolveEphemeralEncryptionKeyEnv({ envPath, env: process.env }))')
  const initEnvAt = source.indexOf('const initEnvironment = {')
  const initializeAt = source.indexOf("['initialize', '--', '--reinstall', '--yes', `--ephemeral-database-guard=")
  assert.ok(keyAt > -1 && initEnvAt > keyAt && initializeAt > initEnvAt)
})
