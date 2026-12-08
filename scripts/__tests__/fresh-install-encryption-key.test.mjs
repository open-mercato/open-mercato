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

  for (const [label, updatedContent, reason] of [
    ['database URL', ENV_CONTENT.replace('/db\r', '/other\r'), 'database-unknown'],
    ['legacy key', ENV_CONTENT.replace('TENANT_DATA_ENCRYPTION_KEY=\r', 'TENANT_DATA_ENCRYPTION_KEY=legacy\r'), 'key-configured'],
    ['Vault configuration', ENV_CONTENT + 'VAULT_ADDR=https://vault.example\r\n', 'vault'],
  ]) {
    test(`${name}: skips when the ${label} changes during the database check`, async (context) => {
      const { dir, envPath } = tempEnv()
      context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
      const env = {}
      const result = await helper.fillFreshInstallEncryptionKey({
        envPath,
        env,
        inspectDatabase: async ({ databaseUrl }) => {
          assert.equal(databaseUrl, 'postgres://u:p@127.0.0.1:5432/db')
          fs.writeFileSync(envPath, updatedContent)
          return 'empty'
        },
        randomSource: fixedRandom,
        log: quiet,
      })
      assert.deepEqual(result, { status: 'skipped', reason })
      assert.equal(fs.readFileSync(envPath, 'utf8'), updatedContent)
      assert.equal(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, undefined)
    })
  }

  const skipCases = [
    ['a key in the environment', { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'env-key' }, ENV_CONTENT, 'key-configured'],
    ['a legacy key in the file', {}, ENV_CONTENT.replace('TENANT_DATA_ENCRYPTION_KEY=\r', 'TENANT_DATA_ENCRYPTION_KEY=legacy\r'), 'key-configured'],
    ['NODE_ENV=production', { NODE_ENV: 'production' }, ENV_CONTENT, 'production'],
    ['VAULT_ADDR', { VAULT_ADDR: 'http://vault' }, ENV_CONTENT, 'vault'],
    ['OM_KMS_DRIVER', { OM_KMS_DRIVER: 'open-mercato/vault' }, ENV_CONTENT, 'kms-driver'],
    ['a blank OM_KMS_DRIVER counts as set (#11659 configuration error)', { OM_KMS_DRIVER: '  ' }, ENV_CONTENT, 'kms-driver'],
    ['a blank OM_KMS_DRIVER line in the file counts as set', {}, ENV_CONTENT.replace('Z=last', 'OM_KMS_DRIVER=\r\nZ=last'), 'kms-driver'],
    ['a commented OM_KMS_DRIVER line does not count', {}, ENV_CONTENT.replace('Z=last', '# OM_KMS_DRIVER=\r\nZ=last'), null],
    ['a double-quoted empty key line counts as absent', {}, 'DATABASE_URL=postgres://x\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=""\nZ=last\n', 'no-key-line'],
    ["a single-quoted empty key line counts as absent", {}, "DATABASE_URL=postgres://x\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=''\nZ=last\n", 'no-key-line'],
    ['ALLOW_DERIVED_KMS_FALLBACK=true', { ALLOW_DERIVED_KMS_FALLBACK: 'true' }, ENV_CONTENT, 'derived-fallback'],
    ['TENANT_DATA_ENCRYPTION=off', { TENANT_DATA_ENCRYPTION: 'off' }, ENV_CONTENT, 'encryption-disabled'],
    ['an unrecognised TENANT_DATA_ENCRYPTION keeps encryption on', { TENANT_DATA_ENCRYPTION: 'maybe' }, ENV_CONTENT, null],
    ['no key line', {}, 'DATABASE_URL=postgres://x\n', 'no-key-line'],
    ['two empty key lines (the parser keeps the last one)', {}, 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\nDATABASE_URL=postgres://x\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n', 'no-key-line'],
    ['a set key line overridden by a later empty one', {}, 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=abc\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n', 'no-key-line'],
    ['a spaced empty key line next to an empty one', {}, 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n  TENANT_DATA_ENCRYPTION_FALLBACK_KEY =\n', 'no-key-line'],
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

  test(`${name}: a file that cannot be read means no fill and no throw`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-install-key-'))
    const logged = []
    const result = await helper.fillFreshInstallEncryptionKey({ envPath: dir, env: {}, inspectDatabase: emptyDatabase, randomSource: fixedRandom, log: (line) => logged.push(line) })
    assert.deepEqual(result, { status: 'skipped', reason: 'error' })
    assert.ok(logged.some((line) => line.includes('Could not fill')))
  })

  test(`${name}: a missing @open-mercato/cli or pg means no fill and no throw`, async () => {
    const { envPath, dir } = tempEnv()
    const result = await helper.fillFreshInstallEncryptionKey({ envPath, env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' }, projectDir: dir, randomSource: fixedRandom, log: quiet, inspectDatabase: (input) => helper.inspectTenantPresence({ ...input, createClient: () => { throw Object.assign(new Error("Cannot find module 'pg'"), { code: 'MODULE_NOT_FOUND' }) } }) })
    assert.deepEqual(result, { status: 'skipped', reason: 'database-unknown' })
    assert.equal(fs.readFileSync(envPath, 'utf8'), ENV_CONTENT)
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

test('adoptFilledEncryptionKey sets a key the init child wrote into the launcher env and stage envs', () => {
  const { envPath } = tempEnv(`A=1\n${FILLED}\n`)
  const env = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '' }
  const stage = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '' }
  assert.deepEqual(scriptHelper.adoptFilledEncryptionKey({ envPath, env, targets: [stage] }), { status: 'adopted' })
  assert.equal(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'cd'.repeat(32))
  assert.equal(stage.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'cd'.repeat(32))
})

test('adoptFilledEncryptionKey never replaces a non-empty launcher key', () => {
  const { envPath } = tempEnv(`${FILLED}\n`)
  const env = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'env-key' }
  const stage = {}
  assert.deepEqual(scriptHelper.adoptFilledEncryptionKey({ envPath, env, targets: [stage] }), { status: 'kept' })
  assert.equal(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'env-key')
  assert.equal(stage.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, undefined)
})

test('adoptFilledEncryptionKey leaves the env alone when the file key is still empty or the file is missing', () => {
  const { envPath, dir } = tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n')
  const env = {}
  assert.deepEqual(scriptHelper.adoptFilledEncryptionKey({ envPath, env }), { status: 'absent' })
  assert.deepEqual(scriptHelper.adoptFilledEncryptionKey({ envPath: path.join(dir, 'missing.env'), env }), { status: 'absent' })
  assert.equal(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, undefined)
})

test('settingsFor: an empty app-file key line does not hide a non-empty root .env key (starter)', async () => {
  const { envPath: rootEnvPath } = tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=root-key\nOTHER=root\n')
  const { dir: appDir } = tempEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\nOTHER=app\n')
  for (const modulePath of ['scripts/dev-encryption-preflight.mjs', 'packages/starter/src/encryption-preflight.mjs']) {
    const { assertEncryptionCompatible: check } = await import(pathToFileURL(path.join(root, modulePath)).href)
    const { settings } = await check({ projectDir: appDir, envFiles: [rootEnvPath], env: {}, runProbe: async () => 'empty' })
    assert.equal(settings.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'root-key', modulePath)
    assert.equal(settings.OTHER, 'app', modulePath)
  }
})

test('the starter preflight and template preflight are byte-identical to the script preflight', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/dev-encryption-preflight.mjs'))
  for (const copy of ['packages/starter/src/encryption-preflight.mjs', 'packages/create-app/template/scripts/dev-encryption-preflight.mjs']) {
    assert.ok(source.equals(fs.readFileSync(path.join(root, copy))), `${copy} differs`)
  }
})

test('turbo passes the encryption configuration to initialize, reinstall and db:migrate (D44)', () => {
  const turbo = JSON.parse(fs.readFileSync(path.join(root, 'turbo.json'), 'utf8'))
  const required = ['TENANT_DATA_ENCRYPTION*', 'VAULT_*', 'OM_KMS_*', 'OM_ENCRYPTION_*', 'ALLOW_DERIVED_KMS_FALLBACK', 'LOOKUP_HASH_PEPPER']
  for (const task of ['initialize', 'reinstall', 'db:migrate']) {
    const passThrough = turbo.tasks[task].passThroughEnv ?? []
    for (const name of required) assert.ok(passThrough.includes(name), `${task} passes ${name}`)
    assert.equal(turbo.tasks[task].cache, false)
  }
})
