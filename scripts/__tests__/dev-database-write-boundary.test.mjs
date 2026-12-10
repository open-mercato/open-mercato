import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const devFiles = ['scripts/dev.mjs', 'packages/create-app/template/scripts/dev.mjs']

function functionText(source, name) {
  const start = source.indexOf(`async function ${name}(`)
  assert.notEqual(start, -1, `${name} is present`)
  const end = source.indexOf('\n}', start)
  assert.notEqual(end, -1, `${name} has a complete body`)
  return source.slice(start, end + 2)
}

function testContext(source, overrides = {}) {
  const context = {
    path,
    process: { cwd: () => '/workspace', env: { DATABASE_URL: 'postgres://from-shell/db', KEEP: 'value' } },
    args: [],
    assertEncryptionCompatible: async ({ env }) => ({ status: 'verified', settings: env }),
    fillFreshInstallEncryptionKey: async () => ({ status: 'skipped', reason: 'key-configured' }),
    isMonorepo: false,
    startupAborted: false,
    verbose: true,
    splashState: { progressCurrent: 0 },
    yarnCommand: 'yarn',
    getDevRunnerLog: () => null,
    classifyStageMarker() {},
    markMemoryTrace() {},
    formatProgressLine: () => '',
    resolveProgressPercent: () => 0,
    updateSplashState() {},
    console: { log() {}, warn() {} },
    shouldAutoMigrateOnDev: () => true,
    ...overrides,
  }
  vm.createContext(context)
  vm.runInContext(`${functionText(source, 'guardDatabaseMutation')};`, context)
  return context
}

for (const file of devFiles) {
  const source = fs.readFileSync(path.join(repoRoot, file), 'utf8')

  for (const launcher of ['runRawYarnCommand', 'runPassthroughStage', 'runRecoveryCommand', 'applyPendingMigrationsBestEffort']) {
    test(`${file}: ${launcher} rejects unacknowledged remote writes before spawning`, async () => {
      let spawned = false
      let checked = false
      const context = testContext(source, {
        async assertDatabaseWriteAllowed() { checked = true; throw new Error('Remote database acknowledgment required') },
        spawnCommand() { spawned = true; throw new Error('must not spawn') },
      })
      const run = vm.runInContext(`(${functionText(source, launcher)})`, context)
      const argumentsForLauncher = launcher === 'runRawYarnCommand' ? [['db:migrate']]
        : launcher === 'applyPendingMigrationsBestEffort' ? []
          : ['Applying migrations', ['db:migrate']]
      await assert.rejects(run(...argumentsForLauncher), /Remote database acknowledgment required/)
      assert.equal(checked, true)
      assert.equal(spawned, false)
    })
  }

  for (const launcher of ['runRawYarnCommand', 'runPassthroughStage', 'runRecoveryCommand', 'applyPendingMigrationsBestEffort', 'provisionMcpApiKey']) {
    test(`${file}: ${launcher} rejects incompatible encryption before any mutation child`, async () => {
      let spawned = false
      const order = []
      const context = testContext(source, {
        async assertDatabaseWriteAllowed() { order.push('remote'); return { remote: false } },
        async assertEncryptionCompatible() { order.push('encryption'); throw Object.assign(new Error('Encryption compatibility rejected'), { name: 'EncryptionCompatibilityError' }) },
        spawnCommand() { spawned = true; throw new Error('must not spawn') },
        spawnMcpCommand() { spawned = true; throw new Error('must not spawn') },
      })
      const run = vm.runInContext(`(${functionText(source, launcher)})`, context)
      const argumentsForLauncher = launcher === 'runRawYarnCommand' ? [['initialize', '--reinstall']]
        : ['applyPendingMigrationsBestEffort', 'provisionMcpApiKey'].includes(launcher) ? []
          : ['Applying migrations', ['db:migrate']]
      if (launcher === 'applyPendingMigrationsBestEffort') await run(...argumentsForLauncher)
      else await assert.rejects(run(...argumentsForLauncher), /Encryption compatibility rejected/)
      assert.deepEqual(order, ['remote', 'encryption'])
      assert.equal(spawned, false)
    })
  }

  test(`${file}: initialization guard inspects the exact child environment after database overrides`, async () => {
    let request
    const context = testContext(source, {
      isMonorepo: true,
      async assertDatabaseWriteAllowed(options) {
        request = options
        return { remote: true, target: 'db.example:5432/client_db', argument: '--allow-remote-database=db.example:5432/client_db' }
      },
    })
    await context.guardDatabaseMutation(['initialize', '--reinstall'], { DATABASE_URL: 'postgres://db.example/client_db' })
    assert.equal(request.projectDir, path.join('/workspace', 'apps', 'mercato'))
    assert.equal(request.env.DATABASE_URL, 'postgres://db.example/client_db')
    assert.equal(request.env.KEEP, 'value')
    assert.equal(context.args[0], '--allow-remote-database=db.example:5432/client_db')
  })

  test(`${file}: a fresh-install key fill after the preflight reaches process.env and the child env`, async () => {
    const order = []
    let fillRequest
    const childEnv = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '' }
    const context = testContext(source, {
      isMonorepo: true,
      async assertDatabaseWriteAllowed() { order.push('write-guard'); return { remote: false } },
      async assertEncryptionCompatible({ env }) { order.push('encryption'); return { status: 'empty', settings: { ...env } } },
      async fillFreshInstallEncryptionKey(options) {
        order.push('fill')
        fillRequest = options
        options.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'generated-key'
        return { status: 'filled', key: 'generated-key' }
      },
    })
    await context.guardDatabaseMutation(['initialize', '--skip-if-initialized'], childEnv)
    assert.deepEqual(order, ['write-guard', 'encryption', 'fill'])
    assert.equal(fillRequest.envPath, path.join('/workspace', 'apps', 'mercato', '.env'))
    assert.equal(context.process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'generated-key')
    assert.equal(childEnv.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, 'generated-key')
  })

  test(`${file}: preflight preserves file-backed demo settings for the app to read after initialization`, async () => {
    const previousDemoEnv = {
      OM_LOGIN_DEMO_ACCOUNTS: 'true',
      OM_LOGIN_DEMO_TENANT_ID: 'previous-tenant',
      OM_LOGIN_DEMO_ORGANIZATION_ID: 'previous-organization',
    }
    const childEnv = { OM_LOGIN_DEMO_ACCOUNTS: 'false' }
    const context = testContext(source, {
      async assertDatabaseWriteAllowed() { return { remote: false } },
      async assertEncryptionCompatible({ env }) { return { status: 'empty', settings: { ...previousDemoEnv, ...env } } },
    })

    await context.guardDatabaseMutation(['initialize', '--skip-if-initialized'], childEnv)

    for (const env of [context.process.env, childEnv]) {
      assert.equal(env.OM_LOGIN_DEMO_ACCOUNTS, 'false')
      assert.equal(env.OM_LOGIN_DEMO_TENANT_ID, undefined)
      assert.equal(env.OM_LOGIN_DEMO_ORGANIZATION_ID, undefined)
      assert.equal(env.KEEP, 'value')
    }
  })

  for (const [label, commandArgs] of [
    ['greenfield --reinstall', ['initialize', '--', '--reinstall']],
    ['setup --reinstall', ['initialize', '--reinstall']],
    ['plain initialize', ['initialize', '--skip-if-initialized']],
    ['migrations', ['db:migrate']],
  ]) {
    test(`${file}: the launcher fill for ${label} always uses the empty-database check`, async () => {
      let fillRequest
      const context = testContext(source, {
        async assertDatabaseWriteAllowed() { return { remote: false } },
        async fillFreshInstallEncryptionKey(options) { fillRequest = options; return { status: 'skipped', reason: 'key-configured' } },
      })
      await context.guardDatabaseMutation(commandArgs, {})
      assert.ok(fillRequest, 'the fill ran')
      assert.equal(fillRequest.reinstall, undefined)
    })
  }

  test(`${file}: mcp:ensure-api-key and recovery migrations after launch never fill`, async () => {
    let filled = 0
    let guarded = 0
    const context = testContext(source, {
      async assertDatabaseWriteAllowed() { guarded += 1; return { remote: false } },
      async fillFreshInstallEncryptionKey() { filled += 1; return { status: 'filled', key: 'k' } },
      spawnCommand() { throw new Error('spawn reached') },
      fs: { mkdirSync() { throw new Error('stop') } },
      mcpKeyFilePath: '/workspace/.mercato/mcp/key',
    })
    const recovery = vm.runInContext(`(${functionText(source, 'runRecoveryCommand')})`, context)
    await assert.rejects(recovery('Applying database migrations', ['db:migrate']), /spawn reached/)
    const mcp = vm.runInContext(`(${functionText(source, 'provisionMcpApiKey')})`, context)
    await mcp().catch(() => {})
    assert.equal(guarded, 2)
    assert.equal(filled, 0)
  })

  for (const runner of ['runGreenfieldDev', 'runClassicGreenfieldDev', 'runStandaloneSetup', 'runClassicStandaloneSetup']) {
    test(`${file}: ${runner} re-reads a key filled by the initialize child before it launches the app`, () => {
      const body = functionText(source, runner)
      const initializeAt = body.search(/\['initialize'/)
      const adoptAt = body.indexOf('adoptKeyFilledByInitialize(')
      const launchAt = body.search(/launch(MonorepoAppDev|StandaloneDev)\(/)
      assert.ok(initializeAt > -1 && adoptAt > initializeAt && launchAt > adoptAt, `${runner}: initialize → re-read → launch`)
    })
  }

  test(`${file}: the re-read sets a filled key in process.env and the stage env without replacing a non-empty value`, () => {
    const start = source.indexOf('function adoptKeyFilledByInitialize(')
    assert.notEqual(start, -1)
    const text = source.slice(start, source.indexOf('\n}', start) + 2)
    const calls = []
    const processEnv = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '' }
    const context = {
      path,
      isMonorepo: true,
      process: { cwd: () => '/workspace', env: processEnv },
      adoptFilledEncryptionKey(options) { calls.push(options) },
    }
    vm.createContext(context)
    vm.runInContext(`${text};`, context)
    const stageEnv = {}
    context.adoptKeyFilledByInitialize(stageEnv)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].envPath, path.join('/workspace', 'apps', 'mercato', '.env'))
    assert.equal(calls[0].env, processEnv)
    assert.equal(calls[0].targets.length, 1)
    assert.equal(calls[0].targets[0], stageEnv)
  })

  test(`${file}: ordinary builds and disabled automatic migrations need no write acknowledgment`, async () => {
    let checked = false
    const context = testContext(source, {
      async assertDatabaseWriteAllowed() { checked = true; throw new Error('must not check') },
      shouldAutoMigrateOnDev: () => false,
      spawnCommand() { throw new Error('must not spawn') },
    })
    await context.guardDatabaseMutation(['build:packages'])
    await context.guardDatabaseMutation(['generate'])
    const migrate = vm.runInContext(`(${functionText(source, 'applyPendingMigrationsBestEffort')})`, context)
    await migrate()
    assert.equal(checked, false)
  })

  test(`${file}: acknowledged database writes reach the mutation launcher`, async () => {
    let checked = false
    let spawned = false
    const context = testContext(source, {
      async assertDatabaseWriteAllowed() { checked = true; return { remote: false } },
      spawnCommand() { spawned = true; throw new Error('spawn reached') },
    })
    const run = vm.runInContext(`(${functionText(source, 'runRawYarnCommand')})`, context)
    await assert.rejects(run(['initialize']), /spawn reached/)
    assert.equal(checked, true)
    assert.equal(spawned, true)
  })
}

test('root and template dev mutation boundaries remain byte-identical', () => {
  assert.equal(fs.readFileSync(path.join(repoRoot, devFiles[0]), 'utf8'), fs.readFileSync(path.join(repoRoot, devFiles[1]), 'utf8'))
})
