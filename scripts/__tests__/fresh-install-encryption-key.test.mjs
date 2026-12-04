import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as scriptHelper from '../fresh-install-encryption-key.mjs'
import { assertEncryptionCompatible } from '../dev-encryption-preflight.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const fixedRandom = (size) => Buffer.alloc(size, 0xcd)
const FILLED = `TENANT_DATA_ENCRYPTION_FALLBACK_KEY=${'cd'.repeat(32)}`
const ENV_CONTENT = '# app\r\nDATABASE_URL=postgres://u:p@127.0.0.1:5432/db\r\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=\r\nTENANT_DATA_ENCRYPTION_KEY=\r\nZ=last\r\n'

const cliHelperModule = await import(pathToFileURL(path.join(root, 'packages/cli/src/lib/fresh-install-encryption-key.ts')).href)
const helpers = [['scripts', scriptHelper], ['cli', cliHelperModule]]

function tempEnv(content = ENV_CONTENT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-install-key-'))
  const envPath = path.join(dir, '.env')
  fs.writeFileSync(envPath, content)
  return { dir, envPath }
}

const emptyDatabase = async () => 'empty'
const quiet = () => {}

test('the starter and create-app template copies are byte-identical to the script helper', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/fresh-install-encryption-key.mjs'))
  for (const copy of ['packages/starter/src/fresh-install-encryption-key.mjs', 'packages/create-app/template/scripts/fresh-install-encryption-key.mjs']) {
    assert.ok(source.equals(fs.readFileSync(path.join(root, copy))), `${copy} differs from scripts/fresh-install-encryption-key.mjs`)
  }
})

test('template-sync tracks the helper', () => {
  assert.match(fs.readFileSync(path.join(root, 'scripts/template-sync.ts'), 'utf8'), /fresh-install-encryption-key\.mjs/)
})

for (const [name, helper] of helpers) {
  test(`${name}: fills only the key line of a fresh install and sets the key in env`, async () => {
    const { envPath } = tempEnv()
    const env = { NODE_ENV: 'development' }
    const logged = []
    const result = await helper.fillFreshInstallEncryptionKey({ envPath, env, inspectDatabase: emptyDatabase, randomSource: fixedRandom, log: (line) => logged.push(line) })
    assert.deepEqual(result, { status: 'filled', key: 'cd'.repeat(32) })
    assert.equal(fs.readFileSync(envPath, 'utf8'), ENV_CONTENT.replace('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\r', `${FILLED}\r`))
    assert.equal(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'cd'.repeat(32))
    assert.ok(logged.some((line) => line.includes('Keep this key')))
  })

  const skipCases = [
    ['a key in the environment', { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'env-key' }, ENV_CONTENT, 'key-configured'],
    ['a legacy key in the file', {}, ENV_CONTENT.replace('TENANT_DATA_ENCRYPTION_KEY=\r', 'TENANT_DATA_ENCRYPTION_KEY=legacy\r'), 'key-configured'],
    ['NODE_ENV=production', { NODE_ENV: 'production' }, ENV_CONTENT, 'production'],
    ['VAULT_ADDR', { VAULT_ADDR: 'http://vault' }, ENV_CONTENT, 'vault'],
    ['OM_KMS_DRIVER', { OM_KMS_DRIVER: 'open-mercato/vault' }, ENV_CONTENT, 'kms-driver'],
    ['a blank OM_KMS_DRIVER does not count', { OM_KMS_DRIVER: '  ' }, ENV_CONTENT, null],
    ['ALLOW_DERIVED_KMS_FALLBACK=true', { ALLOW_DERIVED_KMS_FALLBACK: 'true' }, ENV_CONTENT, 'derived-fallback'],
    ['TENANT_DATA_ENCRYPTION=off', { TENANT_DATA_ENCRYPTION: 'off' }, ENV_CONTENT, 'encryption-disabled'],
    ['an unrecognised TENANT_DATA_ENCRYPTION keeps encryption on', { TENANT_DATA_ENCRYPTION: 'maybe' }, ENV_CONTENT, null],
    ['no key line', {}, 'DATABASE_URL=postgres://x\n', 'no-key-line'],
  ]
  for (const [label, env, content, reason] of skipCases) {
    test(`${name}: ${label}`, async () => {
      const { envPath } = tempEnv(content)
      const result = await helper.fillFreshInstallEncryptionKey({ envPath, env: { ...env }, inspectDatabase: emptyDatabase, randomSource: fixedRandom, log: quiet })
      if (reason === null) {
        assert.equal(result.status, 'filled')
      } else {
        assert.deepEqual(result, { status: 'skipped', reason })
        assert.equal(fs.readFileSync(envPath, 'utf8'), content)
      }
    })
  }

  for (const [label, line, filled] of [
    ['a double-quoted empty key', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=""', FILLED],
    ["a single-quoted empty key", "TENANT_DATA_ENCRYPTION_FALLBACK_KEY=''", FILLED],
    ['an export-prefixed empty key', 'export TENANT_DATA_ENCRYPTION_FALLBACK_KEY=', `export ${FILLED}`],
  ]) {
    test(`${name}: ${label} line is filled`, async () => {
      const { envPath } = tempEnv(`DATABASE_URL=postgres://x\n${line}\nZ=last\n`)
      const result = await helper.fillFreshInstallEncryptionKey({ envPath, env: {}, inspectDatabase: emptyDatabase, randomSource: fixedRandom, log: quiet })
      assert.equal(result.status, 'filled')
      assert.equal(fs.readFileSync(envPath, 'utf8'), `DATABASE_URL=postgres://x\n${filled}\nZ=last\n`)
    })
  }

  test(`${name}: a database that holds a tenant gets no key, unless it is a reinstall`, async () => {
    const { envPath } = tempEnv()
    const hasTenant = async () => 'has-tenant'
    assert.deepEqual(
      await helper.fillFreshInstallEncryptionKey({ envPath, env: {}, inspectDatabase: hasTenant, randomSource: fixedRandom, log: quiet }),
      { status: 'skipped', reason: 'database-has-tenant' },
    )
    assert.equal(fs.readFileSync(envPath, 'utf8'), ENV_CONTENT)
    const reinstall = await helper.fillFreshInstallEncryptionKey({ envPath, env: {}, reinstall: true, inspectDatabase: hasTenant, randomSource: fixedRandom, log: quiet })
    assert.equal(reinstall.status, 'filled')
  })

  test(`${name}: an unreachable database gets no key`, async () => {
    const { envPath } = tempEnv()
    const result = await helper.fillFreshInstallEncryptionKey({ envPath, env: {}, inspectDatabase: async () => 'unknown', randomSource: fixedRandom, log: quiet })
    assert.deepEqual(result, { status: 'skipped', reason: 'database-unknown' })
  })

  test(`${name}: tenant presence reads the tenants table and treats a missing database as empty`, async () => {
    const client = (answers) => () => ({
      connect: async () => { if (answers.connectError) throw answers.connectError },
      query: async (sql) => (sql.includes('to_regclass') ? { rows: [{ regclass: answers.table ? 'tenants' : null }] } : { rows: answers.rows }),
      end: async () => {},
    })
    const url = 'postgres://u:p@127.0.0.1:5432/db'
    assert.equal(await helper.inspectTenantPresence({ databaseUrl: url, createClient: client({ table: false }) }), 'empty')
    assert.equal(await helper.inspectTenantPresence({ databaseUrl: url, createClient: client({ table: true, rows: [] }) }), 'empty')
    assert.equal(await helper.inspectTenantPresence({ databaseUrl: url, createClient: client({ table: true, rows: [{}] }) }), 'has-tenant')
    assert.equal(await helper.inspectTenantPresence({ databaseUrl: url, createClient: client({ connectError: Object.assign(new Error('missing'), { code: '3D000' }) }) }), 'empty')
    assert.equal(await helper.inspectTenantPresence({ databaseUrl: url, createClient: client({ connectError: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }) }), 'unknown')
    assert.equal(await helper.inspectTenantPresence({ databaseUrl: '' }), 'unknown')
  })
}

test('settingsFor lets a key in the file win over an inherited empty string', async () => {
  const { dir } = tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=file-key\nOTHER=file\n')
  const { settings } = await assertEncryptionCompatible({
    projectDir: dir,
    env: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '', OTHER: 'env' },
    runProbe: async () => 'empty',
  })
  assert.equal(settings.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'file-key')
  assert.equal(settings.OTHER, 'env')
})

test('settingsFor keeps a non-empty inherited key over the file', async () => {
  const { dir } = tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=file-key\n')
  const { settings } = await assertEncryptionCompatible({
    projectDir: dir,
    env: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'env-key' },
    runProbe: async () => 'empty',
  })
  assert.equal(settings.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'env-key')
})
