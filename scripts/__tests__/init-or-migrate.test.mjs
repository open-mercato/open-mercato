import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const scriptPath = path.join(repoRoot, 'docker/scripts/init-or-migrate.sh')
const templateScriptPath = path.join(repoRoot, 'packages/create-app/template/docker/scripts/init-or-migrate.sh')

function runScript({
  seeded = false,
  encryptionRejected = false,
  encryptionRejectedAtSync = false,
  initFails = false,
  initReportsExistingUsers = false,
  syncFails = false,
  migrateFails = false,
  migrateExitCode = 1,
  script = scriptPath,
  extraEnv = {},
  scriptArgs = [],
} = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-or-migrate-'))
  const markerFile = path.join(tempDir, 'marker', '.seeded')
  const stepsFile = path.join(tempDir, 'steps.txt')
  const preflightCallsFile = path.join(tempDir, 'preflight-calls.txt')
  const frozenEnvLogFile = path.join(tempDir, 'frozen-env.txt')
  const copiedScript = path.join(tempDir, 'init-or-migrate.sh')
  fs.copyFileSync(script, copiedScript)
  fs.writeFileSync(path.join(tempDir, 'encryption-preflight.mjs'), `
    import { spawnSync } from 'node:child_process'
    import fs from 'node:fs'
    fs.appendFileSync(${JSON.stringify(preflightCallsFile)}, 'call\\n')
    if (process.env.TEST_ENCRYPTION_REJECTED === '1') { console.error('Encryption compatibility rejected'); process.exit(78) }
    const frozenEnv = { ...process.env, TEST_FROZEN_ENCRYPTION_ENV: 'verified-from-preflight' }
    const shellFlags = process.argv[4] === '--non-login-shell' ? '-c' : '-lc'
    if (shellFlags === '-lc' && process.env.TEST_LOGIN_SHELL_PATH) {
      frozenEnv.PATH = process.env.TEST_LOGIN_SHELL_PATH
    }
    const result = spawnSync('sh', [shellFlags, process.argv[3]], { stdio: 'inherit', env: frozenEnv })
    process.exit(result.status ?? 1)
  `)

  if (seeded) {
    fs.mkdirSync(path.dirname(markerFile), { recursive: true })
    fs.writeFileSync(markerFile, '')
  }

  const record = (step) =>
    `printf '%s\\n' ${step} >> ${JSON.stringify(stepsFile)}; printf '%s=%s\\n' ${step} "$TEST_FROZEN_ENCRYPTION_ENV" >> ${JSON.stringify(frozenEnvLogFile)}`
  const initCommand = initReportsExistingUsers
    ? `${record('init')}; echo 'Initialization aborted: found 3 existing user(s) in the database.'; exit 1`
    : initFails
      ? `${record('init')}; echo 'boom'; exit 1`
      : record('init')
  const migrateCommand = migrateFails
    ? `${record('migrate')}; exit ${migrateExitCode}`
    : record('migrate')
  const syncCommand = encryptionRejectedAtSync
    ? "echo 'Encryption compatibility rejected' >&2; exit 78"
    : syncFails
      ? `${record('sync')}; exit 1`
      : record('sync')

  const result = spawnSync('sh', [copiedScript, ...scriptArgs], {
    env: {
      ...process.env,
      INIT_MARKER_FILE: markerFile,
      TEST_ENCRYPTION_REJECTED: encryptionRejected ? '1' : '0',
      INIT_COMMAND: initCommand,
      MIGRATE_COMMAND: migrateCommand,
      SYNC_ROLE_ACLS_COMMAND: syncCommand,
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 30_000,
  })

  const steps = fs.existsSync(stepsFile)
    ? fs.readFileSync(stepsFile, 'utf8').split('\n').filter(Boolean)
    : []
  const preflightCalls = fs.existsSync(preflightCallsFile)
    ? fs.readFileSync(preflightCallsFile, 'utf8').split('\n').filter(Boolean).length
    : 0
  const frozenEnvLines = fs.existsSync(frozenEnvLogFile)
    ? fs.readFileSync(frozenEnvLogFile, 'utf8').split('\n').filter(Boolean)
    : []
  const markerExists = fs.existsSync(markerFile)

  fs.rmSync(tempDir, { recursive: true, force: true })

  return { markerExists, result, steps, preflightCalls, frozenEnvLines }
}

test('already-seeded run syncs role ACLs after migrating with a single preflight check', () => {
  const { result, steps, preflightCalls, frozenEnvLines } = runScript({ seeded: true })

  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(steps, ['migrate', 'sync'])
  assert.equal(preflightCalls, 1)
  assert.deepEqual(frozenEnvLines, ['migrate=verified-from-preflight', 'sync=verified-from-preflight'])
})

test('first run leaves role ACLs to the initializer with a single preflight check', () => {
  const { markerExists, result, steps, preflightCalls, frozenEnvLines } = runScript()

  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(steps, ['init'])
  assert.equal(markerExists, true)
  assert.equal(preflightCalls, 1)
  assert.deepEqual(frozenEnvLines, ['init=verified-from-preflight'])
})

test('recovery from an already-initialized database syncs role ACLs after migrating with a single preflight check', () => {
  const { markerExists, result, steps, preflightCalls, frozenEnvLines } = runScript({ initReportsExistingUsers: true })

  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(steps, ['init', 'migrate', 'sync'])
  assert.equal(markerExists, true)
  assert.equal(preflightCalls, 1)
  assert.deepEqual(frozenEnvLines, [
    'init=verified-from-preflight',
    'migrate=verified-from-preflight',
    'sync=verified-from-preflight',
  ])
})

test('a failing role ACL sync warns without blocking startup', () => {
  const { result, steps, preflightCalls } = runScript({ seeded: true, syncFails: true })

  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(steps, ['migrate', 'sync'])
  assert.equal(preflightCalls, 1)
  assert.match(result.stdout, /WARNING: role ACL sync failed/)
})

test('an initialization failure still aborts startup', () => {
  const { markerExists, result, preflightCalls } = runScript({ initFails: true })

  assert.notEqual(result.status, 0)
  assert.equal(markerExists, false)
  assert.equal(preflightCalls, 1)
})

test('a failing migration on an already-seeded run aborts startup with the migration exit status', () => {
  const { result, steps, preflightCalls } = runScript({ seeded: true, migrateFails: true, migrateExitCode: 3 })

  assert.equal(result.status, 3, result.stderr)
  assert.deepEqual(steps, ['migrate'])
  assert.equal(preflightCalls, 1)
})

test('the create-app template ships the same boot script', () => {
  assert.equal(fs.readFileSync(templateScriptPath, 'utf8'), fs.readFileSync(scriptPath, 'utf8'))
})

test('the create-app first-run flow preserves initialization success and failure', () => {
  for (const initFails of [false, true]) {
    const { markerExists, result, steps } = runScript({ script: templateScriptPath, initFails })
    assert.equal(result.status, initFails ? 1 : 0, result.stderr)
    assert.equal(markerExists, !initFails)
    assert.deepEqual(steps, ['init'])
  }
})

test('container setup rejects incompatible encryption before initialize, migrate, ACL sync or marker writes', () => {
  for (const seeded of [false, true]) {
    const { result, steps, markerExists, preflightCalls } = runScript({ seeded, encryptionRejected: true })
    assert.equal(result.status, 78)
    assert.deepEqual(steps, [])
    assert.equal(markerExists, seeded)
    assert.equal(preflightCalls, 1)
    assert.match(result.stdout, /Encryption compatibility rejected/)
  }
})

test('external environment variables or flags cannot bypass encryption preflight', () => {
  const { result, steps, preflightCalls } = runScript({
    seeded: true,
    encryptionRejected: true,
    extraEnv: {
      OM_ENCRYPTION_PREFLIGHT_VERIFIED: '1',
      OM_SKIP_ENCRYPTION_PREFLIGHT: '1',
      SKIP_ENCRYPTION_PREFLIGHT: '1',
    },
    scriptArgs: ['--skip-preflight', '--internal-boot'],
  })

  assert.equal(result.status, 78)
  assert.deepEqual(steps, [])
  assert.equal(preflightCalls, 1)
  assert.match(result.stdout, /Encryption compatibility rejected/)
})

test('an encryption refusal before role ACL synchronization aborts startup instead of becoming a nonfatal sync warning', () => {
  const { result, steps, preflightCalls } = runScript({ seeded: true, encryptionRejectedAtSync: true })
  assert.equal(result.status, 78)
  assert.deepEqual(steps, ['migrate'])
  assert.equal(preflightCalls, 1)
  assert.match(result.stdout, /Encryption compatibility rejected/)
})

test('CLI recovery retry executes without re-running encryption preflight', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-or-migrate-bin-'))
  const retryMarker = path.join(binDir, 'retried')
  const yarnLog = path.join(binDir, 'yarn.log')
  const fakeYarn = path.join(binDir, 'yarn')
  fs.writeFileSync(fakeYarn, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(yarnLog)}\n`, { mode: 0o755 })
  const retryMigrateCommand = `if [ ! -f ${JSON.stringify(retryMarker)} ]; then touch ${JSON.stringify(retryMarker)}; echo 'command not found: mercato'; exit 127; fi; printf '%s\\n' "migrate-retried=$TEST_FROZEN_ENCRYPTION_ENV" >> ${JSON.stringify(yarnLog)}`

  try {
    const { result, steps, preflightCalls } = runScript({
      seeded: true,
      extraEnv: {
        PATH: `${binDir}:${process.env.PATH}`,
        TEST_LOGIN_SHELL_PATH: process.env.PATH,
        MIGRATE_COMMAND: retryMigrateCommand,
      },
    })

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(steps, ['sync'])
    assert.equal(preflightCalls, 1)
    assert.match(result.stdout, /Open Mercato CLI missing; running yarn install and retrying/)
    assert.deepEqual(
      fs.readFileSync(yarnLog, 'utf8').trim().split('\n'),
      ['install', 'migrate-retried=verified-from-preflight'],
    )
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('default SYNC_ROLE_ACLS_COMMAND passes --if-changed on subsequent boots', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-or-migrate-default-sync-'))
  const yarnLog = path.join(binDir, 'yarn.log')
  const fakeYarn = path.join(binDir, 'yarn')
  fs.writeFileSync(fakeYarn, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(yarnLog)}\n`, { mode: 0o755 })

  try {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-or-migrate-default-'))
    const markerFile = path.join(tempDir, 'marker', '.seeded')
    const copiedScript = path.join(tempDir, 'init-or-migrate.sh')
    fs.copyFileSync(scriptPath, copiedScript)
    fs.writeFileSync(path.join(tempDir, 'encryption-preflight.mjs'), `
      import { spawnSync } from 'node:child_process'
      const result = spawnSync('sh', ['-c', process.argv[3]], { stdio: 'inherit', env: process.env })
      process.exit(result.status ?? 1)
    `)
    fs.mkdirSync(path.dirname(markerFile), { recursive: true })
    fs.writeFileSync(markerFile, '')

    const env = {
      ...process.env,
      INIT_MARKER_FILE: markerFile,
      MIGRATE_COMMAND: 'true',
      PATH: `${binDir}:${process.env.PATH}`,
    }
    delete env.SYNC_ROLE_ACLS_COMMAND

    try {
      const result = spawnSync('sh', [copiedScript], { env, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(
        fs.readFileSync(yarnLog, 'utf8').trim().split('\n'),
        ['mercato auth sync-role-acls --if-changed'],
      )
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})
