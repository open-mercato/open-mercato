import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assertEncryptionCompatible, inspectEncryptionCompatibility, resolveDatabaseSslConfig, resolvePreflightTimeoutMs, runEncryptionGuardedSetupCommand } from '../encryption-preflight.mjs'
import { encryptWithAesGcm, decryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'

const correct = Buffer.alloc(32, 1).toString('base64')
const wrong = Buffer.alloc(32, 2).toString('base64')
const tenant = 'scope-fixture'
const sealed = encryptWithAesGcm('private-fixture', correct).raw

test('symlinked helper entrypoints reject incompatible configuration instead of silently succeeding', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'om-preflight-symlink-'))
  try {
    const scripts = [
      new URL('../encryption-preflight.mjs', import.meta.url),
      new URL('../../../../scripts/dev-encryption-preflight.mjs', import.meta.url),
      new URL('../../../create-app/template/scripts/dev-encryption-preflight.mjs', import.meta.url),
    ]
    for (const [index, script] of scripts.entries()) {
      const scriptPath = fileURLToPath(script)
      const linkedDirectory = path.join(directory, `helper-${index}`)
      fs.symlinkSync(path.dirname(scriptPath), linkedDirectory, 'junction')
      const link = path.join(linkedDirectory, path.basename(scriptPath))
      for (const [mode, expectedStatus] of [['--encryption-probe', 1], ['--run-setup-command', 78]]) {
        const result = spawnSync(process.execPath, [link, mode, 'exit 91'], {
          cwd: directory,
          env: { ...process.env, DATABASE_URL: '' },
          encoding: 'utf8',
          timeout: 10_000,
        })
        assert.equal(result.status, expectedStatus, result.stderr)
        if (mode === '--run-setup-command') assert.match(result.stderr, /database writes are blocked/)
      }
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('a new database still requires a ready explicit driver and the probe waits for driver close', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-preflight-kms-lifecycle-'))
  const modules = path.join(dir, 'node_modules')
  function writeModule(name, source) {
    const file = path.join(modules, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  const marker = path.join(dir, 'closed')
  try {
    writeModule('@open-mercato/cli/index.js', '')
    writeModule('@open-mercato/shared/lib/encryption/keyPolicy.js', `
      exports.assertEncryptionKeyPolicy = () => {
        if (process.env.FIXTURE_PUBLISHED_KEY) {
          throw Object.assign(new Error('TENANT_DATA_ENCRYPTION_FALLBACK_KEY is published; see #replace-a-published-key'), {
            [Symbol.for('@open-mercato/shared/encryption/PublishedEncryptionKeyError')]: true,
          })
        }
      }
    `)
    writeModule('pg/index.js', `
      exports.Client = class {
        on() {}
        async connect() { throw Object.assign(new Error('fixture database missing'), { code: '3D000' }) }
        async end() {}
      }
    `)
    writeModule('@open-mercato/shared/lib/bootstrap/dynamicLoader.js', `
      exports.prepareKmsDriverFromAppRoot = async () => {
        if (process.env.OM_KMS_DRIVER !== 'fixture/ready') throw new Error('fixture driver unavailable')
      }
    `)
    writeModule('@open-mercato/shared/lib/encryption/kms-driver.js', `
      exports.closeKmsDriver = async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
        require('node:fs').writeFileSync(process.env.FIXTURE_CLOSE_MARKER, 'closed')
      }
    `)
    const run = driver => assertEncryptionCompatible({
      projectDir: dir,
      env: { ...process.env, DATABASE_URL: 'postgres://localhost/fixture', OM_KMS_DRIVER: driver, FIXTURE_CLOSE_MARKER: marker },
    })
    await assert.rejects(assertEncryptionCompatible({
      projectDir: dir,
      env: { FIXTURE_PUBLISHED_KEY: '1' },
    }), {
      message: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY is published; see #replace-a-published-key',
      reason: 'published-key',
    })
    assert.equal(fs.existsSync(marker), false)
    assert.equal((await run('fixture/ready')).status, 'empty')
    assert.equal(fs.readFileSync(marker, 'utf8'), 'closed')
    await assert.rejects(run('fixture/offline'), /writes are blocked/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function fixture(records, options = {}) {
  const queries = []
  let fetched = false
  const client = { async query(sql) {
    queries.push(sql)
    if (sql.includes('FROM pg_class')) {
      const base = { schema: 'public', name: options.table ?? 'fixture', kind: 'r', rls: false }
      return { rows: [{ ...base, column: 'value', type: 'text', builtin_type: true, ...options.metadata }, ...(records.some(record => record.tenant_id) ? [{ ...base, column: 'tenant_id', type: 'uuid', builtin_type: true }] : [])] }
    }
    if (sql.startsWith('SELECT EXISTS')) return { rows: [{ populated: records.length > 0 }] }
    if (sql.includes('SELECT DISTINCT tenant_id')) return { rows: [...new Set(records.map(record => record.tenant_id).filter(Boolean))].map(scope => ({ scope })) }
    if (sql.startsWith('FETCH')) { const rows = fetched ? [] : records.map(record => ({ record: structuredClone(record) })); fetched = true; return { rows } }
    return { rows: [] }
  } }
  const keyReads = []
  const kms = {
    isHealthy: () => true,
    async getTenantDek(keyId) { keyReads.push(keyId); return { key: correct } },
    async createTenantDek() { assert.fail('preflight must never create a key') },
  }
  return { client, kms, decrypt: decryptWithAesGcm, resolveKeyId: entityId => `system:${entityId}`, queries, keyReads }
}

test('authenticates actual AES envelopes and nested JSON without any SQL or KMS mutation', async () => {
  const nested = encryptWithAesGcm(JSON.stringify({ inner: sealed }), correct).raw
  const input = fixture([{ tenant_id: tenant, doc: [{ secret: nested }] }])
  assert.equal(await inspectEncryptionCompatibility(input), 'verified')
  assert.deepEqual(input.keyReads, [tenant])
  assert.equal(input.queries.at(-1), 'ROLLBACK')
  assert.ok(input.queries.includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'))
  assert.ok(input.queries.every(sql => !/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/.test(sql)))
})

test('wrong keys, missing keys and unavailable KMS all reject with transaction rollback', async () => {
  for (const getTenantDek of [async () => ({ key: wrong }), async () => null, async () => { throw new Error('secret-should-not-escape') }]) {
    const input = fixture([{ tenant_id: tenant, value: sealed }])
    input.kms.getTenantDek = getTenantDek
    await assert.rejects(inspectEncryptionCompatibility(input))
    assert.equal(input.queries.at(-1), 'ROLLBACK')
  }
})

test('a row sealed with the derived read key opens when the KMS lists read keys', async () => {
  const derived = Buffer.alloc(32, 3).toString('base64')
  const derivedSealed = encryptWithAesGcm('outage-fixture', derived).raw
  const input = fixture([{ tenant_id: tenant, value: derivedSealed }, { tenant_id: tenant, value: sealed }])
  const readKeyLookups = []
  input.kms.getTenantReadDeks = async (keyId) => { readKeyLookups.push(keyId); return [{ key: correct }, { key: derived }] }
  assert.equal(await inspectEncryptionCompatibility(input), 'verified')
  assert.deepEqual(readKeyLookups, [tenant])
  assert.equal(input.queries.at(-1), 'ROLLBACK')
})

test('a row no listed read key opens still rejects, and a KMS without read keys stays single-key', async () => {
  const derivedSealed = encryptWithAesGcm('outage-fixture', Buffer.alloc(32, 3).toString('base64')).raw
  const listed = fixture([{ tenant_id: tenant, value: derivedSealed }])
  listed.kms.getTenantReadDeks = async () => [{ key: correct }, { key: wrong }]
  await assert.rejects(inspectEncryptionCompatibility(listed))
  const singleKey = fixture([{ tenant_id: tenant, value: derivedSealed }])
  await assert.rejects(inspectEncryptionCompatibility(singleKey))
  assert.deepEqual(singleKey.keyReads, [tenant])
})

test('scalar tables discard non-candidate rows before JSON projection and retain tenant scope discovery', async () => {
  const input = fixture([{ tenant_id: tenant, value: sealed }])
  assert.equal(await inspectEncryptionCompatibility(input), 'verified')
  assert.ok(input.queries.some(sql => sql.includes('SELECT DISTINCT tenant_id')))
  assert.ok(input.queries.some(sql => sql.includes('CASE WHEN possible_envelope') && sql.includes(`strpos("value"::text, '==:v') > 0`)))
  for (const metadata of [{ type: 'jsonb' }, { builtin_type: false }]) {
    const other = fixture([{ value: 'public' }], { metadata })
    await inspectEncryptionCompatibility(other)
    assert.ok(other.queries.every(sql => !sql.includes('strpos(')))
  }
})

test('canceled statements and sample budget limits retain redacted failure reasons', async () => {
  const input = fixture([{ tenant_id: tenant, value: sealed }])
  const query = input.client.query
  input.client.query = async (sql) => {
    if (sql.startsWith('FETCH')) throw Object.assign(new Error('private database detail'), { code: '57014' })
    return query(sql)
  }
  const options = { projectDir: os.tmpdir(), env: {} }
  const verifyRefusal = (runProbe, expected) => assert.rejects(assertEncryptionCompatible({
    ...options, runProbe,
  }), error => expected.test(error.message) && !/private database detail|restore/i.test(error.message))
  await verifyRefusal(() => inspectEncryptionCompatibility(input), /timed out or its database query was canceled/)
  assert.equal(input.queries.at(-1), 'ROLLBACK')
  assert.ok(input.queries.every(sql => !sql.startsWith('CLOSE')))
  for (const limits of [{ maxRows: 0 }, { maxBytes: 0 }]) {
    await verifyRefusal(() => inspectEncryptionCompatibility({ ...fixture([{ tenant_id: tenant, value: sealed }]), ...limits }),
      /exceeded its sample row or byte limit/)
  }
  for (const [status, message] of [['timed-out', /timed out/], ['limit-exceeded', /exceeded its sample/]]) {
    await verifyRefusal(async () => status, message)
  }
})

test('the preflight time budget defaults to five minutes and accepts only bounded whole milliseconds', async () => {
  for (const [raw, expected] of [[undefined, 300_000], ['', 300_000], ['  ', 300_000], ['1000', 1_000], [' 600000 ', 600_000], ['3600000', 3_600_000]]) {
    assert.equal(resolvePreflightTimeoutMs({ OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS: raw }), expected)
  }
  for (const raw of ['0', '999', '3600001', '-1', '1.5', '1e6', '0x1000', '10s', 'unlimited', "1000'; DROP TABLE users"]) {
    await assert.rejects(assertEncryptionCompatible({
      projectDir: os.tmpdir(),
      env: { OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS: raw },
      runProbe: async () => assert.fail('an invalid budget must refuse before any probe starts'),
    }), /OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS must be a whole number.*database writes are blocked/)
  }
})

test('the budget sets the PostgreSQL statement timeout', async () => {
  for (const [options, expected] of [[{}, "'300000ms'"], [{ timeoutMs: 45_000 }, "'45000ms'"]]) {
    const input = fixture([{ tenant_id: tenant, value: sealed }])
    await inspectEncryptionCompatibility({ ...input, ...options })
    assert.ok(input.queries.includes(`SET LOCAL statement_timeout = ${expected}`))
  }
})

test('the isolated probe derives its client and process limits from the configured budget', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-preflight-budget-'))
  const marker = path.join(dir, 'client-options.json')
  function writeModule(name, source) {
    const file = path.join(dir, 'node_modules', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  try {
    writeModule('@open-mercato/cli/index.js', '')
    writeModule('@open-mercato/shared/lib/encryption/keyPolicy.js', 'exports.assertEncryptionKeyPolicy = () => {}')
    writeModule('pg/index.js', `
      exports.Client = class {
        constructor(options) { require('node:fs').writeFileSync(process.env.FIXTURE_OPTIONS_MARKER, JSON.stringify(options)) }
        on() {}
        async connect() {
          if (process.env.FIXTURE_HANG) return new Promise(() => setInterval(() => {}, 1000))
          throw Object.assign(new Error('fixture database missing'), { code: '3D000' })
        }
        async end() {}
      }
    `)
    const env = { ...process.env, DATABASE_URL: 'postgres://localhost/fixture', FIXTURE_OPTIONS_MARKER: marker }
    delete env.OM_KMS_DRIVER
    delete env.OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS
    const queryTimeout = () => JSON.parse(fs.readFileSync(marker, 'utf8')).query_timeout
    const timers = t.mock.method(globalThis, 'setTimeout')
    const processLimit = () => timers.mock.calls.at(-1).arguments[1]
    assert.equal((await assertEncryptionCompatible({ projectDir: dir, env })).status, 'empty')
    assert.equal(queryTimeout(), 305_000)
    assert.equal(processLimit(), 310_000)
    fs.writeFileSync(path.join(dir, '.env'), 'OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS=120000\n')
    assert.equal((await assertEncryptionCompatible({ projectDir: dir, env })).status, 'empty')
    assert.equal(queryTimeout(), 125_000)
    assert.equal(processLimit(), 130_000)
    await assert.rejects(assertEncryptionCompatible({
      projectDir: dir, env: { ...env, OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS: '1000', FIXTURE_HANG: '1' },
    }), /timed out or its database query was canceled/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the database SSL settings follow the same DB_SSL rules as the application', () => {
  const url = 'postgres://localhost/fixture'
  assert.equal(resolveDatabaseSslConfig({ DATABASE_URL: url }), undefined)
  assert.equal(resolveDatabaseSslConfig({ DATABASE_URL: url, DB_SSL: 'false' }), undefined)
  assert.deepEqual(resolveDatabaseSslConfig({ DATABASE_URL: url, DB_SSL: 'true' }), { rejectUnauthorized: true })
  assert.deepEqual(resolveDatabaseSslConfig({ DATABASE_URL: url, DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'false' }), { rejectUnauthorized: false })
  assert.deepEqual(resolveDatabaseSslConfig({ DATABASE_URL: `${url}?sslmode=require` }), { rejectUnauthorized: true })
  assert.deepEqual(resolveDatabaseSslConfig({ DATABASE_URL: `${url}?ssl=true`, DB_SSL_REJECT_UNAUTHORIZED: 'false' }), { rejectUnauthorized: false })
})

test('the isolated probe connects with the DB_SSL settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-preflight-ssl-'))
  const marker = path.join(dir, 'client-options.json')
  function writeModule(name, source) {
    const file = path.join(dir, 'node_modules', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  try {
    writeModule('@open-mercato/cli/index.js', '')
    writeModule('@open-mercato/shared/lib/encryption/keyPolicy.js', 'exports.assertEncryptionKeyPolicy = () => {}')
    writeModule('pg/index.js', `
      exports.Client = class {
        constructor(options) { require('node:fs').writeFileSync(process.env.FIXTURE_OPTIONS_MARKER, JSON.stringify(options)) }
        on() {}
        async connect() { throw Object.assign(new Error('fixture database missing'), { code: '3D000' }) }
        async end() {}
      }
    `)
    const env = { DATABASE_URL: 'postgres://localhost/fixture', FIXTURE_OPTIONS_MARKER: marker }
    const ssl = () => JSON.parse(fs.readFileSync(marker, 'utf8')).ssl
    assert.equal((await assertEncryptionCompatible({ projectDir: dir, env })).status, 'empty')
    assert.equal(ssl(), undefined)
    assert.equal((await assertEncryptionCompatible({ projectDir: dir, env: { ...env, DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'false' } })).status, 'empty')
    assert.deepEqual(ssl(), { rejectUnauthorized: false })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('system-scoped onboarding keeps its system key after tenant assignment', async () => {
  const input = fixture([{ tenant_id: tenant, value: sealed }], { table: 'onboarding_requests' })
  assert.equal(await inspectEncryptionCompatibility(input), 'verified')
  assert.deepEqual(input.keyReads, ['system:onboarding:onboarding_request'])
})

test('authenticates v2 AAD-bound entity envelopes using encryption_maps and fails closed on wrong key or tampered record binding', async () => {
  const recordId = '00000000-0000-4000-8000-000000000099'
  const otherRecordId = '00000000-0000-4000-8000-000000000098'
  const entityId = 'customers:customer_entity'
  const v2Sealed = encryptWithAesGcm('v2-secret', correct, {
    version: 'v2',
    aad: { tenantId: tenant, entityId, field: 'description', recordId },
  }).raw
  const makeClient = (rowRecordId) => {
    let fetched = false
    return {
      async query(sql) {
        if (sql.includes('FROM pg_class')) {
          return {
            rows: [
              { schema: 'public', name: 'encryption_maps', kind: 'r', rls: false, column: 'entity_id', type: 'text', builtin_type: true },
              { schema: 'public', name: 'encryption_maps', kind: 'r', rls: false, column: 'fields_json', type: 'jsonb', builtin_type: true },
              { schema: 'public', name: 'customer_entities', kind: 'r', rls: false, column: 'id', type: 'uuid', builtin_type: true },
              { schema: 'public', name: 'customer_entities', kind: 'r', rls: false, column: 'tenant_id', type: 'uuid', builtin_type: true },
              { schema: 'public', name: 'customer_entities', kind: 'r', rls: false, column: 'description', type: 'text', builtin_type: true },
            ],
          }
        }
        if (sql.includes('FROM "public"."encryption_maps"') && sql.includes('SELECT DISTINCT')) {
          return { rows: [{ entity_id: entityId, fields_json: [{ field: 'description' }] }] }
        }
        if (sql.startsWith('SELECT EXISTS')) return { rows: [{ populated: !sql.includes('encryption_maps') }] }
        if (sql.includes('SELECT DISTINCT tenant_id')) return { rows: [{ scope: tenant }] }
        if (sql.startsWith('FETCH')) {
          const rows = fetched ? [] : [{ record: { id: rowRecordId, tenant_id: tenant, description: v2Sealed } }]
          fetched = true
          return { rows }
        }
        return { rows: [] }
      },
    }
  }
  const kms = (key) => ({ async getTenantDek() { return { key } } })
  assert.equal(await inspectEncryptionCompatibility({
    client: makeClient(recordId),
    kms: kms(correct),
    decrypt: decryptWithAesGcm,
    resolveKeyId: id => `system:${id}`,
  }), 'verified')
  await assert.rejects(inspectEncryptionCompatibility({
    client: makeClient(recordId),
    kms: kms(wrong),
    decrypt: decryptWithAesGcm,
    resolveKeyId: id => `system:${id}`,
  }))
  await assert.rejects(inspectEncryptionCompatibility({
    client: makeClient(otherRecordId),
    kms: kms(correct),
    decrypt: decryptWithAesGcm,
    resolveKeyId: id => `system:${id}`,
  }))

  const onboardingV2 = encryptWithAesGcm('founder@example.com', correct, {
    version: 'v2',
    aad: { tenantId: 'system:onboarding:onboarding_request', entityId: 'onboarding:onboarding_request', field: 'email', recordId },
  }).raw
  const onboardingInput = fixture([{ id: recordId, tenant_id: tenant, email: onboardingV2 }], { table: 'onboarding_requests' })
  assert.equal(await inspectEncryptionCompatibility(onboardingInput), 'verified')

  const indexRowId = '00000000-0000-4000-8000-000000000077'
  const personEntityId = '00000000-0000-4000-8000-000000000078'
  const indexedEmailV2 = encryptWithAesGcm('indexed@example.com', correct, {
    version: 'v2',
    aad: { tenantId: tenant, entityId: 'customers:customer_entity', field: 'primary_email', recordId: personEntityId },
  }).raw
  const indexClient = (() => {
    let fetched = false
    return {
      async query(sql) {
        if (sql.includes('FROM pg_class')) {
          return {
            rows: [
              { schema: 'public', name: 'entity_indexes', kind: 'r', rls: false, column: 'id', type: 'uuid', builtin_type: true },
              { schema: 'public', name: 'entity_indexes', kind: 'r', rls: false, column: 'tenant_id', type: 'uuid', builtin_type: true },
              { schema: 'public', name: 'entity_indexes', kind: 'r', rls: false, column: 'entity_type', type: 'text', builtin_type: true },
              { schema: 'public', name: 'entity_indexes', kind: 'r', rls: false, column: 'entity_id', type: 'text', builtin_type: true },
              { schema: 'public', name: 'entity_indexes', kind: 'r', rls: false, column: 'doc', type: 'jsonb', builtin_type: true },
            ],
          }
        }
        if (sql.startsWith('SELECT EXISTS')) return { rows: [{ populated: true }] }
        if (sql.includes('SELECT DISTINCT tenant_id')) return { rows: [{ scope: tenant }] }
        if (sql.startsWith('FETCH')) {
          const rows = fetched ? [] : [{
            record: {
              id: indexRowId,
              tenant_id: tenant,
              entity_type: 'customers:customer_person_profile',
              entity_id: personEntityId,
              doc: { id: personEntityId, primary_email: indexedEmailV2 },
            },
          }]
          fetched = true
          return { rows }
        }
        return { rows: [] }
      },
    }
  })()
  assert.equal(await inspectEncryptionCompatibility({
    client: indexClient,
    kms: kms(correct),
    decrypt: decryptWithAesGcm,
    resolveKeyId: id => `system:${id}`,
  }), 'verified')
})

test('empty, plaintext-only and unavailable KMS have distinct safe outcomes', async () => {
  assert.equal(await inspectEncryptionCompatibility(fixture([])), 'empty')
  assert.equal(await inspectEncryptionCompatibility(fixture([{ tenant_id: tenant, value: 'plain' } ])), 'plaintext-only')
  const unavailable = fixture([{ tenant_id: tenant, value: 'plain' }])
  unavailable.kms.getTenantDek = async () => null
  await assert.rejects(inspectEncryptionCompatibility(unavailable))
  assert.equal(await inspectEncryptionCompatibility({ ...unavailable, ...fixture([{ value: 'plain' }]), kms: unavailable.kms, encryptionEnabled: false }), 'plaintext-only')
})

test('unknown versions, malformed ciphertext, unknown scope, incomplete scans and RLS fail closed', async () => {
  for (const input of [
    fixture([{ tenant_id: tenant, value: sealed.replace(/v1$/, 'v2') }]),
    fixture([{ tenant_id: tenant, value: 'AAAAAAAAAAAAAAAA:badpayload:AAAAAAAAAAAAAAAAAAAAAA==:v1' }]),
    fixture([{ value: sealed }]),
    { ...fixture([{ tenant_id: tenant, value: sealed }]), maxRows: 0 },
    { ...fixture([{ tenant_id: tenant, value: sealed }]), maxBytes: 0 },
    fixture([], { metadata: { rls: true } }),
    fixture([], { metadata: { kind: 'f' } }),
    fixture([{ value: '\\x0102' }], { metadata: { type: 'bytea' } }),
  ]) await assert.rejects(inspectEncryptionCompatibility(input))
})

test('allows opaque KMS wrapped DEK binary column on enterprise_kms_dek_envelopes', async () => {
  const input = fixture([{ wrapped_dek_blob: '\\x010203' }], {
    table: 'enterprise_kms_dek_envelopes',
    metadata: { column: 'wrapped_dek_blob', type: 'bytea' },
  })
  assert.equal(await inspectEncryptionCompatibility(input), 'plaintext-only')
})

test('wrapper redacts all provider errors and preserves environment bytes on rejection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-encryption-redaction-'))
  try {
    const file = path.join(dir, '.env')
    const before = 'TENANT_DATA_ENCRYPTION_KEY=fixture-secret\n'
    fs.writeFileSync(file, before)
    await assert.rejects(assertEncryptionCompatible({ projectDir: dir, env: {}, runProbe: async () => { throw new Error('fixture-secret https://token@vault.example') } }), error => {
      assert.ok(!error.message.includes('fixture-secret'))
      assert.ok(!error.message.includes('vault.example'))
      return /writes are blocked/.test(error.message)
    })
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('starter rejects incompatible reuse before migration, initialize, marker or env writes', async () => {
  const { databaseStep } = await import('../steps.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-encryption-step-'))
  try {
    const app = path.join(dir, 'apps', 'mercato'); fs.mkdirSync(app, { recursive: true })
    const file = path.join(app, '.env'); const before = 'DATABASE_URL=postgres://fixture@localhost/app\n'
    fs.writeFileSync(file, before)
    const commands = []
    await assert.rejects(databaseStep.apply({
      repoRoot: dir, env: {}, flags: {}, log() {},
      assertDatabaseWriteAllowedImpl: async () => ({ connectionEnv: {} }),
      assertEncryptionCompatibleImpl: () => assertEncryptionCompatible({ projectDir: app, env: {}, runProbe: async () => 'rejected' }),
      runStreamingImpl(...args) { commands.push(args) },
    }), /writes are blocked/)
    assert.deepEqual(commands, [])
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.deepEqual(fs.readdirSync(dir), ['apps'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('all consumers ship the same preflight implementation and invoke it at the existing write boundary', () => {
  const source = fs.readFileSync(new URL('../encryption-preflight.mjs', import.meta.url))
  for (const file of ['../../../../scripts/dev-encryption-preflight.mjs', '../../../create-app/template/scripts/dev-encryption-preflight.mjs']) {
    assert.deepEqual(source, fs.readFileSync(new URL(file, import.meta.url)))
  }
  for (const file of ['../../../../scripts/dev.mjs', '../../../create-app/template/scripts/dev.mjs']) {
    const script = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    const boundary = script.slice(script.indexOf('async function guardDatabaseMutation'), script.indexOf('async function applyDatabaseNameOverrideIfRequested'))
    assert.ok(boundary.indexOf('assertEncryptionCompatible') > boundary.indexOf('assertDatabaseWriteAllowed'))
  }
})


test('environment convergence never generates an encryption fallback for reused Vault or alternate-key configuration', async () => {
  const { envFilesStep } = await import('../steps.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-encryption-env-'))
  try {
    const app = path.join(dir, 'apps', 'mercato'); fs.mkdirSync(app, { recursive: true })
    const before = 'VAULT_ADDR=http://vault.fixture\nVAULT_TOKEN=fixture-token\nTENANT_DATA_ENCRYPTION_KEY=existing-fixture-key\n'
    fs.writeFileSync(path.join(dir, '.env'), before)
    fs.writeFileSync(path.join(app, '.env'), before)
    await envFilesStep.apply({ repoRoot: dir, company: { env: {} }, log() {} })
    for (const file of [path.join(dir, '.env'), path.join(app, '.env')]) {
      const after = fs.readFileSync(file, 'utf8')
      assert.ok(after.startsWith(before))
      assert.ok(!after.includes('TENANT_DATA_ENCRYPTION_FALLBACK_KEY'))
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})


test('ordinary version-suffixed plaintext remains compatible before and after authenticated decryption', async () => {
  assert.equal(await inspectEncryptionCompatibility(fixture([{ tenant_id: tenant, value: 'customeraccount1:entity:key:v1' }])), 'plaintext-only')
  const plaintext = 'urn:om:sku:v2'
  assert.equal(await inspectEncryptionCompatibility(fixture([{ value: plaintext }])), 'plaintext-only')
  assert.equal(await inspectEncryptionCompatibility(fixture([{ tenant_id: tenant, value: plaintext }])), 'plaintext-only')
  const encrypted = encryptWithAesGcm(plaintext, correct).raw
  assert.equal(await inspectEncryptionCompatibility(fixture([{ tenant_id: tenant, value: encrypted }])), 'verified')
})


test('container command wrapper freezes verified settings and never spawns on rejection', async () => {
  let spawned = false
  await assert.rejects(runEncryptionGuardedSetupCommand('fixture-command', {
    verify: async () => { throw new Error('rejected') },
    spawnCommand: () => { spawned = true; throw new Error('must not launch') },
  }), /rejected/)
  assert.equal(spawned, false)
  let received
  const result = await runEncryptionGuardedSetupCommand('fixture-command', {
    verify: async () => ({ settings: { DATABASE_URL: 'verified-fixture', TENANT_DATA_ENCRYPTION_KEY: 'verified-fixture-key' } }),
    spawnCommand: (command, args, options) => {
      received = { command, args, env: options.env }
      const child = new EventEmitter()
      child.kill = () => {}
      setImmediate(() => child.emit('exit', 7))
      return child
    },
  })
  assert.equal(result, 7)
  assert.equal(received.command, 'sh')
  assert.equal(received.env.DATABASE_URL, 'verified-fixture')
  assert.equal(received.env.TENANT_DATA_ENCRYPTION_KEY, 'verified-fixture-key')
})


test('brand-new environments receive unique encryption configuration shared by root and app', async () => {
  const { ensureEnvFiles } = await import('../env-setup.mjs')
  const directories = []
  const keys = []
  try {
    for (const index of [0, 1]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `om-fresh-encryption-${index}-`)); directories.push(dir)
      const app = path.join(dir, 'apps', 'mercato'); fs.mkdirSync(app, { recursive: true })
      fs.writeFileSync(path.join(app, '.env.example'), 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=public-fixture-placeholder\nJWT_SECRET=placeholder\n')
      ensureEnvFiles(dir, { log() {}, warn() {}, env: {} })
      const rootKey = fs.readFileSync(path.join(dir, '.env'), 'utf8').match(/^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=(.+)$/m)?.[1]
      assert.match(rootKey, /^[a-f0-9]{64}$/)
      assert.ok(fs.readFileSync(path.join(app, '.env'), 'utf8').includes(`TENANT_DATA_ENCRYPTION_FALLBACK_KEY=${rootKey}`))
      keys.push(rootKey)
    }
    assert.notEqual(keys[0], keys[1])
  } finally { for (const dir of directories) fs.rmSync(dir, { recursive: true, force: true }) }
})


test('supplied root, ambient and company key/KMS settings survive missing app environment creation without introducing a fallback', async () => {
  const { ensureEnvFiles } = await import('../env-setup.mjs')
  const { parseEnv } = await import('node:util')
  const cases = [
    { root: 'OM_KMS_DRIVER=open-mercato/vault\n', env: {}, extraDefaults: {}, expected: ['OM_KMS_DRIVER', 'open-mercato/vault'] },
    { env: { OM_KMS_DRIVER: 'fixture/selected' }, extraDefaults: {}, expected: ['OM_KMS_DRIVER', 'fixture/selected'] },
    { root: 'TENANT_DATA_ENCRYPTION=off\n', env: {}, extraDefaults: {}, expected: ['TENANT_DATA_ENCRYPTION', 'off'] },
    { root: 'TENANT_DATA_ENCRYPTION_KEY=root-fixture-key\n', env: {}, extraDefaults: {}, expected: ['TENANT_DATA_ENCRYPTION_KEY', 'root-fixture-key'] },
    { root: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=user-original\n', env: {}, extraDefaults: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'company-default' }, expected: ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'user-original'] },
    { env: { TENANT_DATA_ENCRYPTION_KEY: 'ambient-fixture-key' }, extraDefaults: {}, expected: ['TENANT_DATA_ENCRYPTION_KEY', 'ambient-fixture-key'] },
    { env: { VAULT_ADDR: 'https://ambient-vault.fixture', VAULT_TOKEN: 'ambient-fixture-token' }, extraDefaults: {}, expected: ['VAULT_ADDR', 'https://ambient-vault.fixture'] },
    { root: 'VAULT_ADDR=https://vault.fixture\nVAULT_TOKEN_FILE=/run/secrets/fixture-vault-token\n', env: {}, extraDefaults: {}, expected: ['VAULT_TOKEN_FILE', '/run/secrets/fixture-vault-token'] },
    { env: { VAULT_ADDR: '' }, extraDefaults: { VAULT_ADDR: 'https://vault.fixture', VAULT_TOKEN: 'fixture-token', POSTGRES_PASSWORD: 'private-fixture-password' }, expected: ['VAULT_ADDR', 'https://vault.fixture'] },
  ]
  for (const configuration of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-supplied-encryption-'))
    try {
      const app = path.join(dir, 'apps', 'mercato'); fs.mkdirSync(app, { recursive: true })
      fs.writeFileSync(path.join(app, '.env.example'), 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=public-fixture-key\n# TENANT_DATA_ENCRYPTION_KEY=commented-example\nTENANT_DATA_ENCRYPTION_KEY=\n# VAULT_ADDR=http://localhost:8200\n# VAULT_TOKEN=default-fixture\n')
      if (configuration.root) fs.writeFileSync(path.join(dir, '.env'), configuration.root)
      const logs = []
      ensureEnvFiles(dir, { ...configuration, log: value => logs.push(value), warn() {} })
      assert.ok(!logs.join(' ').includes('fixture-token'))
      assert.ok(!logs.join(' ').includes('private-fixture-password'))
      assert.ok(!logs.join(' ').includes(configuration.expected[1]))
      const rootSettings = parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8'))
      const appSettings = parseEnv(fs.readFileSync(path.join(app, '.env'), 'utf8'))
      assert.equal(appSettings[configuration.expected[0]], configuration.expected[1])
      const expectedFallback = configuration.expected[0] === 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' ? configuration.expected[1] : ''
      assert.equal(appSettings.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, expectedFallback)
      assert.equal(rootSettings.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, expectedFallback || undefined)
      if (configuration.root || configuration.extraDefaults[configuration.expected[0]]) {
        assert.equal(rootSettings[configuration.expected[0]], configuration.expected[1])
      }
      if (configuration.env.VAULT_TOKEN) assert.equal(appSettings.VAULT_TOKEN, configuration.env.VAULT_TOKEN)
      const result = await assertEncryptionCompatible({ projectDir: app, env: {}, runProbe: async (_project, settings) => {
        assert.equal(settings[configuration.expected[0]], configuration.expected[1])
        assert.equal(settings.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, expectedFallback)
        return 'plaintext-only'
      } })
      assert.equal(result.status, 'plaintext-only')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }
})


test('supplied encryption strings round-trip through root/app dotenv without changing quotes, slashes or hash characters', async () => {
  const { ensureEnvFiles } = await import('../env-setup.mjs')
  const { parseEnv } = await import('node:util')
  for (const key of ['TENANT_DATA_ENCRYPTION_KEY', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY']) {
    for (const secret of ['fixture"key', String.raw`fixture\key`, 'fixture#key', 'fixture$key', 'fixture$&key']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-key-roundtrip-'))
      try {
        const app = path.join(dir, 'apps', 'mercato'); fs.mkdirSync(app, { recursive: true })
        fs.writeFileSync(path.join(app, '.env.example'), 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=public-fixture-key\nTENANT_DATA_ENCRYPTION_KEY=\n')
        ensureEnvFiles(dir, { env: {}, extraDefaults: { [key]: secret }, log() {}, warn() {} })
        assert.equal(parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8'))[key], secret)
        assert.equal(parseEnv(fs.readFileSync(path.join(app, '.env'), 'utf8'))[key], secret)
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    }
  }
})

test('unrepresentable supplied encryption configuration fails before environment creation without echoing key material', async () => {
  const { ensureEnvFiles } = await import('../env-setup.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-key-render-rejection-'))
  try {
    const app = path.join(dir, 'apps', 'mercato'); fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(path.join(app, '.env.example'), 'TENANT_DATA_ENCRYPTION_KEY=\n')
    assert.throws(() => ensureEnvFiles(dir, { env: {}, extraDefaults: { TENANT_DATA_ENCRYPTION_KEY: "fixture'key" }, log() {}, warn() {} }), error => {
      assert.ok(!error.message.includes("fixture'key"))
      return /do not edit or regenerate encryption keys/.test(error.message)
    })
    assert.equal(fs.existsSync(path.join(dir, '.env')), false)
    assert.equal(fs.existsSync(path.join(app, '.env')), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('freshly migrated empty database with search_token_backfill_state __migration__ sentinel returns empty without requiring a search key', async () => {
  const makeClient = (backfillHasNonSentinelRow) => ({
    async query(sql) {
      if (sql.includes('FROM pg_class')) {
        return {
          rows: [
            { schema: 'public', name: 'mikro_orm_migrations_query_index', kind: 'r', rls: false, column: 'name', type: 'text', builtin_type: true },
            { schema: 'public', name: 'search_token_backfill_state', kind: 'r', rls: false, column: 'scope_key', type: 'text', builtin_type: true },
            { schema: 'public', name: 'search_token_backfill_state', kind: 'r', rls: false, column: 'phase', type: 'text', builtin_type: true },
          ],
        }
      }
      if (sql.includes('mikro_orm_migrations_query_index')) {
        return { rows: [{ populated: true }] }
      }
      if (sql.startsWith('SELECT EXISTS') && sql.includes('"search_token_backfill_state"')) {
        assert.match(sql, /"scope_key" <> '__migration__'/)
        return { rows: [{ populated: backfillHasNonSentinelRow }] }
      }
      if (sql.startsWith('FETCH FORWARD')) {
        return { rows: [] }
      }
      return { rows: [] }
    },
  })

  let keyCheckCalls = 0
  const emptyResult = await inspectEncryptionCompatibility({
    client: makeClient(false),
    kms: { getTenantDek: async () => null },
    decrypt: decryptWithAesGcm,
    resolveKeyId: () => 'unused',
    loadForms: async () => ({ unwrap: async () => {}, decrypt: async () => {} }),
    assertSearchTokenKeyConfigured: () => {
      keyCheckCalls += 1
      throw new Error('search key missing')
    },
  })
  assert.equal(emptyResult, 'empty')
  assert.equal(keyCheckCalls, 0)

  const populatedResult = await inspectEncryptionCompatibility({
    client: makeClient(true),
    kms: { getTenantDek: async () => null },
    decrypt: decryptWithAesGcm,
    resolveKeyId: () => 'unused',
    loadForms: async () => ({ unwrap: async () => {}, decrypt: async () => {} }),
    assertSearchTokenKeyConfigured: () => {
      keyCheckCalls += 1
    },
  })
  assert.equal(populatedResult, 'plaintext-only')
  assert.equal(keyCheckCalls, 1)
})
