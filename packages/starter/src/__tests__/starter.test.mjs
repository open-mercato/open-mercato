import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { detectDocker, parseComposePsOutput, resolveRepoRoot } from '../compose.mjs'
import { hostTrustEnv, summarizeProbeResults, writeCaBundle } from '../certs.mjs'
import { DEFAULT_OPENCODE_BASE_IMAGE, DEFAULT_PORTS, resolveStackPorts } from '../constants.mjs'
import { addEnvValue, readEnvValue, setEnvValue } from '../env-file.mjs'
import { ensureLlmProvider, syncProviderConfigToAppEnv } from '../providers.mjs'
import { ensureWindowsUtf8Console, resolveSpawnCommand } from '../spawn.mjs'
import { StepBlocked, buildToolchainStep, containerRuntimeStep, databaseStep, envFilesStep, hostGatewayStep, infraUpStep, serviceConfigurationStep, serviceConnectionsStep, buildUpSteps, clearConvergenceState, databaseIsInitialized, listMigrationModules, migrationsFingerprint, probePostgresCredentials, readAppliedMigrationModules, resolveOpencodeBaseImage, runSteps, workspaceBuildStep } from '../steps.mjs'
import { ensureEnvFiles, ensureOpenCodePassword, openCodeProbeOptions } from '../env-setup.mjs'
import { describeInfraProblem, devRuntimeArgs, externalDatabaseHost, removeLeftoverComposeResources, resolveUpMode, startInfra } from '../infra.mjs'
import { detectDockerRuntime, detectWsl, findPortConflicts, findUnhealthyServices, formatInfraProblem, startInfraServices } from '../infra-preflight.mjs'
import { checkBuildToolchain, defenderExclusionCovers, detectHostGateway, hostIpCandidates } from '../doctor.mjs'
import { collectStatus } from '../supervise.mjs'
import { waitForHttp } from '../waits.mjs'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeFakeRepo() {
  const dir = makeTempDir('om-starter-repo-')
  fs.mkdirSync(path.join(dir, 'starters', 'docker'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'starters', 'docker', 'compose.infra.yml'), 'services: {}\n')
  return dir
}

test('ensureWindowsUtf8Console switches the console code page only on win32 and never throws', () => {
  const calls = []
  const fakeSpawnSync = (command, args) => {
    calls.push({ command, args })
    return { status: 0 }
  }

  assert.equal(ensureWindowsUtf8Console({ platform: 'linux', spawnSyncImpl: fakeSpawnSync }), false)
  assert.equal(calls.length, 0)

  assert.equal(ensureWindowsUtf8Console({ platform: 'win32', spawnSyncImpl: fakeSpawnSync, systemRoot: 'C:\\Windows' }), true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['65001'])
  assert.ok(calls[0].command.endsWith(path.join('System32', 'chcp.com')))

  const throwingSpawnSync = () => {
    throw new Error('no console attached')
  }
  assert.equal(ensureWindowsUtf8Console({ platform: 'win32', spawnSyncImpl: throwingSpawnSync }), false)
})

test('resolveRepoRoot walks up to the compose marker and returns null outside a repo', () => {
  const repo = makeFakeRepo()
  const nested = path.join(repo, 'packages', 'starter', 'src')
  fs.mkdirSync(nested, { recursive: true })
  assert.equal(resolveRepoRoot(nested), repo)
  const outside = makeTempDir('om-starter-outside-')
  assert.equal(resolveRepoRoot(outside), null)
})

test('parseComposePsOutput accepts both NDJSON and array formats', () => {
  const ndjson = '{"Service":"postgres","State":"running"}\n{"Service":"redis","State":"exited"}'
  assert.equal(parseComposePsOutput(ndjson).length, 2)
  const array = '[{"Service":"postgres","State":"running"}]'
  assert.equal(parseComposePsOutput(array)[0].Service, 'postgres')
  assert.deepEqual(parseComposePsOutput(''), [])
})

test('addEnvValue is fill-missing-only and replaceEmpty fills bare placeholders', () => {
  const dir = makeTempDir('om-starter-env-')
  const envPath = path.join(dir, '.env')
  fs.writeFileSync(envPath, 'EXISTING=keep\nEMPTY=\n')
  assert.equal(addEnvValue(envPath, 'EXISTING', 'overwrite'), false)
  assert.equal(readEnvValue(envPath, 'EXISTING'), 'keep')
  assert.equal(addEnvValue(envPath, 'EMPTY', 'filled', { replaceEmpty: true }), true)
  assert.equal(readEnvValue(envPath, 'EMPTY'), 'filled')
  assert.equal(addEnvValue(envPath, 'NEW', 'value'), true)
  assert.equal(readEnvValue(envPath, 'NEW'), 'value')
})

test('setEnvValue overwrites existing lines and appends missing ones', () => {
  const dir = makeTempDir('om-starter-setenv-')
  const envPath = path.join(dir, '.env')
  fs.writeFileSync(envPath, 'OM_AI_PROVIDER=openai\nOTHER=keep\n')
  assert.equal(setEnvValue(envPath, 'OM_AI_PROVIDER', 'azure'), true)
  assert.equal(readEnvValue(envPath, 'OM_AI_PROVIDER'), 'azure')
  assert.equal(readEnvValue(envPath, 'OTHER'), 'keep')
  assert.equal(setEnvValue(envPath, 'OM_AI_MODEL', 'my-deployment'), true)
  assert.equal(readEnvValue(envPath, 'OM_AI_MODEL'), 'my-deployment')
})

test('syncProviderConfigToAppEnv mirrors root AI config into the app env without rotating keys', () => {
  const dir = makeTempDir('om-starter-llm-sync-')
  const rootEnv = path.join(dir, '.env')
  const appEnv = path.join(dir, 'app.env')
  fs.writeFileSync(rootEnv, 'OM_AI_PROVIDER=azure\nOM_AI_MODEL=my-deployment\nAZURE_OPENAI_API_KEY=root-secret\nAZURE_OPENAI_BASE_URL=https://example.azure.com\n')
  fs.writeFileSync(appEnv, 'OM_AI_PROVIDER=openai\nOM_AI_MODEL=gpt-5-mini\nAZURE_OPENAI_API_KEY=\nAZURE_OPENAI_BASE_URL=\n')

  syncProviderConfigToAppEnv({ rootEnv, appEnv }, () => {})

  assert.equal(readEnvValue(appEnv, 'OM_AI_PROVIDER'), 'azure')
  assert.equal(readEnvValue(appEnv, 'OM_AI_MODEL'), 'my-deployment')
  assert.equal(readEnvValue(appEnv, 'AZURE_OPENAI_API_KEY'), 'root-secret')
  assert.equal(readEnvValue(appEnv, 'AZURE_OPENAI_BASE_URL'), 'https://example.azure.com')

  fs.writeFileSync(appEnv, 'OM_AI_PROVIDER=azure\nAZURE_OPENAI_API_KEY=manually-rotated\n')
  syncProviderConfigToAppEnv({ rootEnv, appEnv }, () => {})
  assert.equal(readEnvValue(appEnv, 'AZURE_OPENAI_API_KEY'), 'manually-rotated')

  syncProviderConfigToAppEnv({ rootEnv, appEnv: path.join(dir, 'missing.env') }, () => {})
  syncProviderConfigToAppEnv({ rootEnv, appEnv: null }, () => {})
})

test('ensureLlmProvider syncs the app env when the root env is already configured', async () => {
  const dir = makeTempDir('om-starter-llm-configured-')
  const rootEnv = path.join(dir, '.env')
  const appEnv = path.join(dir, 'app.env')
  fs.writeFileSync(rootEnv, 'OM_AI_PROVIDER=azure\nOM_AI_MODEL=my-deployment\nAZURE_OPENAI_API_KEY=root-secret\n')
  fs.writeFileSync(appEnv, 'OM_AI_PROVIDER=openai\nAZURE_OPENAI_API_KEY=\n')

  const outcome = await ensureLlmProvider({ rootEnv, appEnv }, { log: () => {}, warn: () => {} })

  assert.equal(outcome, 'configured')
  assert.equal(readEnvValue(appEnv, 'OM_AI_PROVIDER'), 'azure')
  assert.equal(readEnvValue(appEnv, 'OM_AI_MODEL'), 'my-deployment')
  assert.equal(readEnvValue(appEnv, 'AZURE_OPENAI_API_KEY'), 'root-secret')
})

test('hostTrustEnv wires CA bundle, system CA flag, and corepack proxy fix', () => {
  const env = hostTrustEnv('/tmp/bundle.pem', { NODE_OPTIONS: '--max-old-space-size=2048', HTTPS_PROXY: 'http://proxy:8080' })
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/tmp/bundle.pem')
  assert.ok(env.NODE_OPTIONS.includes('--use-system-ca'))
  assert.ok(env.NODE_OPTIONS.includes('--max-old-space-size=2048'))
  assert.equal(env.NODE_USE_ENV_PROXY, '1')
  const noProxy = hostTrustEnv(null, {})
  assert.equal(noProxy.NODE_EXTRA_CA_CERTS, undefined)
  assert.equal(noProxy.NODE_USE_ENV_PROXY, undefined)
  assert.ok(noProxy.NODE_OPTIONS.includes('--use-system-ca'))
})

test('writeCaBundle merges company bundles and captured certs, returns null when empty', () => {
  const repo = makeFakeRepo()
  const companyBundle = path.join(repo, 'company-ca.pem')
  fs.writeFileSync(companyBundle, '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n')
  const bundlePath = writeCaBundle(repo, {
    companyBundles: [companyBundle],
    capturedPems: [{ fingerprint: 'FP', subject: 'Test Interception CA', pem: '-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\n' }],
  })
  const content = fs.readFileSync(bundlePath, 'utf8')
  assert.ok(content.includes('AAA'))
  assert.ok(content.includes('BBB'))
  assert.ok(content.includes('Test Interception CA'))
  assert.equal(writeCaBundle(repo, { companyBundles: [], capturedPems: [] }), null)
})

test('summarizeProbeResults buckets probe outcomes', () => {
  const summary = summarizeProbeResults([
    { host: 'a', status: 'ok' },
    { host: 'b', status: 'intercepted' },
    { host: 'c', status: 'unreachable' },
  ])
  assert.equal(summary.clean.length, 1)
  assert.equal(summary.intercepted[0].host, 'b')
  assert.equal(summary.unreachable[0].host, 'c')
})

test('resolveStackPorts honors env overrides and falls back to defaults', () => {
  const repo = makeFakeRepo()
  const ports = resolveStackPorts(repo, { POSTGRES_PORT: '5433', APP_PORT: 'not-a-number' })
  assert.equal(ports.postgres, 5433)
  assert.equal(ports.app, DEFAULT_PORTS.app)
  assert.equal(ports.mcp, DEFAULT_PORTS.mcp)
})

test('resolveSpawnCommand leaves real executables and unix platforms shell-free', () => {
  assert.deepEqual(resolveSpawnCommand('docker', ['compose', 'version'], { platform: 'win32' }), {
    command: 'docker',
    args: ['compose', 'version'],
    spawnOptions: {},
  })
  assert.deepEqual(resolveSpawnCommand('yarn', ['install'], { platform: 'linux' }), {
    command: 'yarn',
    args: ['install'],
    spawnOptions: {},
  })
})

test('resolveSpawnCommand hands cmd.exe one pre-quoted command line for Windows shims', () => {
  const plain = resolveSpawnCommand('yarn', ['--version'], { platform: 'win32' })
  assert.equal(plain.command, 'yarn --version')
  assert.deepEqual(plain.args, [])
  assert.equal(plain.spawnOptions.shell, true)

  const quoted = resolveSpawnCommand('corepack', ['prepare', 'yarn@4.12.0', '--activate'], { platform: 'win32' })
  assert.equal(quoted.command, 'corepack prepare yarn@4.12.0 --activate')

  const spaced = resolveSpawnCommand('yarn.cmd', ['run', 'a b'], { platform: 'win32' })
  assert.equal(spaced.command, 'yarn.cmd run "a b"')
})

test('resolveSpawnCommand rejects cmd metacharacters instead of degrading into injection', () => {
  assert.throws(() => resolveSpawnCommand('yarn', ['%TEMP%'], { platform: 'win32' }))
  assert.throws(() => resolveSpawnCommand('yarn', ['a&whoami'], { platform: 'win32' }))
  assert.throws(() => resolveSpawnCommand('npm', ['pkg|rm'], { platform: 'win32' }))
})

function quietCtx(overrides = {}) {
  return { assertEncryptionCompatibleImpl: async ({ env }) => ({ status: 'verified', settings: env }), assertDatabaseWriteAllowedImpl: async () => ({ remote: false }), log: () => {}, flags: {}, company: { steps: { disable: [], extra: [] } }, ...overrides }
}

test('runSteps skips satisfied steps, applies unsatisfied ones, and stops on StepBlocked with guidance', async () => {
  const order = []
  const steps = [
    { id: 'done', title: 'Done', async check() { order.push('check:done'); return { ok: true, detail: 'ok' } }, async apply() { order.push('apply:done') } },
    { id: 'todo', title: 'Todo', async check() { return { ok: false, detail: '' } }, async apply() { order.push('apply:todo') } },
    { id: 'skipped', title: 'Skipped', appliesTo: () => false, async check() { order.push('check:skipped'); return { ok: false } } },
  ]
  const outcome = await runSteps(steps, quietCtx())
  assert.equal(outcome.ok, true)
  assert.deepEqual(order, ['check:done', 'apply:todo'])

  const blocked = await runSteps([
    { id: 'gate', title: 'Gate', async check() { throw new StepBlocked('gate', ['install the thing']) } },
    { id: 'never', title: 'Never', async check() { order.push('check:never'); return { ok: true } } },
  ], quietCtx())
  assert.equal(blocked.ok, false)
  assert.equal(blocked.blockedStep, 'gate')
  assert.ok(!order.includes('check:never'))
})

test('runSteps reports step failures without throwing', async () => {
  const outcome = await runSteps([
    { id: 'boom', title: 'Boom', async check() { return { ok: false } }, async apply() { throw new Error('exploded') } },
  ], quietCtx())
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failedStep, 'boom')
})

test('migrationsFingerprint tracks Migration*.ts files and ignores snapshot dot-files', () => {
  const repo = makeFakeRepo()
  const migrationsDir = path.join(repo, 'packages', 'core', 'src', 'modules', 'demo', 'migrations')
  fs.mkdirSync(migrationsDir, { recursive: true })
  fs.writeFileSync(path.join(migrationsDir, 'Migration20260101000000.ts'), 'export class M {}\n')
  const initial = migrationsFingerprint(repo)

  fs.writeFileSync(path.join(migrationsDir, '.snapshot-open-mercato.json'), '{"changed":true}\n')
  assert.equal(migrationsFingerprint(repo), initial)

  fs.writeFileSync(path.join(migrationsDir, 'Migration20260102000000.ts'), 'export class M2 {}\n')
  assert.notEqual(migrationsFingerprint(repo), initial)

  const appMigrations = path.join(repo, 'apps', 'mercato', 'src', 'modules', 'local', 'migrations')
  fs.mkdirSync(appMigrations, { recursive: true })
  const withApp = migrationsFingerprint(repo)
  fs.writeFileSync(path.join(appMigrations, 'Migration20260103000000.ts'), 'export class M3 {}\n')
  assert.notEqual(migrationsFingerprint(repo), withApp)
})

test('clearConvergenceState removes markers but keeps mode and db-initialized state', () => {
  const repo = makeFakeRepo()
  const stateDir = path.join(repo, '.mercato', 'starter')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'mode'), 'hybrid\n')
  fs.writeFileSync(path.join(stateDir, 'install.hash'), 'abc\n')
  fs.writeFileSync(path.join(stateDir, 'db-initialized-cafe01'), 'when\n')
  fs.writeFileSync(path.join(stateDir, 'db-migrations-cafe01'), 'hash\n')

  const cleared = clearConvergenceState(repo)
  assert.deepEqual(cleared.sort(), ['db-migrations-cafe01', 'install.hash'])
  assert.deepEqual(fs.readdirSync(stateDir).sort(), ['db-initialized-cafe01', 'mode'])
  assert.deepEqual(clearConvergenceState(path.join(repo, 'nope')), [])
})

test('listMigrationModules names every module that ships Migration files', () => {
  const repo = makeFakeRepo()
  const orchestratorDir = path.join(repo, 'packages', 'enterprise', 'src', 'modules', 'agent_orchestrator', 'migrations')
  const customersDir = path.join(repo, 'packages', 'core', 'src', 'modules', 'customers', 'migrations')
  const emptyDir = path.join(repo, 'packages', 'core', 'src', 'modules', 'no_migrations', 'migrations')
  fs.mkdirSync(orchestratorDir, { recursive: true })
  fs.mkdirSync(customersDir, { recursive: true })
  fs.mkdirSync(emptyDir, { recursive: true })
  fs.writeFileSync(path.join(orchestratorDir, 'Migration20260101000000_agent_orchestrator.ts'), 'x')
  fs.writeFileSync(path.join(customersDir, 'Migration20260101000000_customers.ts'), 'x')
  fs.writeFileSync(path.join(emptyDir, '.snapshot-open-mercato.json'), '{}')

  const modules = listMigrationModules(repo)
  assert.deepEqual([...modules].sort(), ['agent_orchestrator', 'customers'])
})

test('readAppliedMigrationModules parses psql bookkeeping tables and returns null when the probe fails', () => {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL=postgres://postgres:pw@127.0.0.1:5432/open-mercato\n')
  const ctx = { repoRoot: repo }

  let seenArgs = null
  const okCompose = (repoRoot, args) => {
    seenArgs = args
    return { status: 0, stdout: 'mikro_orm_migrations_customers\nmikro_orm_migrations_agent_orchestrator\n\n' }
  }
  const applied = readAppliedMigrationModules(ctx, { runComposeImpl: okCompose })
  assert.deepEqual([...applied].sort(), ['agent_orchestrator', 'customers'])
  assert.ok(seenArgs.includes('open-mercato'))

  assert.equal(readAppliedMigrationModules(ctx, { runComposeImpl: () => ({ status: 1, stdout: '' }) }), null)
  assert.equal(readAppliedMigrationModules(ctx, { runComposeImpl: () => { throw new Error('compose missing') } }), null)
})

test('resolveOpencodeBaseImage: env wins, then .env, then the pinned default', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'om-starter-opencode-'))
  try {
    assert.equal(
      resolveOpencodeBaseImage(root, {}),
      DEFAULT_OPENCODE_BASE_IMAGE,
    )
    fs.writeFileSync(path.join(root, '.env'), 'OPENCODE_BASE_IMAGE=registry.corp/opencode-base:1.18.3\n')
    assert.equal(
      resolveOpencodeBaseImage(root, {}),
      'registry.corp/opencode-base:1.18.3',
    )
    assert.equal(
      resolveOpencodeBaseImage(root, { OPENCODE_BASE_IMAGE: 'override/base:2' }),
      'override/base:2',
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('checkBuildToolchain is a no-op off Windows and the gate only applies to hybrid+win32', () => {
  if (process.platform !== 'win32') {
    assert.equal(checkBuildToolchain(), null)
  }
  // The converge gate never runs off Windows, and never in docker mode.
  assert.equal(buildToolchainStep.appliesTo({ mode: 'hybrid' }), process.platform === 'win32')
  assert.equal(buildToolchainStep.appliesTo({ mode: 'docker' }), false)
})

test('buildToolchainStep warns instead of blocking when the workspace install already converged', async () => {
  const repo = makeFakeRepo()
  const missingToolchain = () => ({ level: 'fail', guide: ['install VC++'] })
  const ctx = { repoRoot: repo, log: () => {}, checkBuildToolchainImpl: missingToolchain }

  // No node_modules, no install marker: an install is pending — hard block.
  await assert.rejects(() => buildToolchainStep.check(ctx), (error) => error instanceof StepBlocked)

  // Converged workspace (node_modules + matching install.hash): warn, no block.
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true })
  fs.mkdirSync(path.join(repo, '.mercato', 'starter'), { recursive: true })
  const currentHash = crypto.createHash('sha256')
    .update('yarn.lock').update(Buffer.alloc(0))
    .update('package.json').update(Buffer.alloc(0))
    .digest('hex')
  fs.writeFileSync(path.join(repo, '.mercato', 'starter', 'install.hash'), `${currentHash}\n`)
  const outcome = await buildToolchainStep.check(ctx)
  assert.equal(outcome.ok, true)
  assert.match(outcome.detail, /already converged/)

  // A pending lockfile change re-arms the hard block.
  fs.writeFileSync(path.join(repo, 'yarn.lock'), 'changed\n')
  await assert.rejects(() => buildToolchainStep.check(ctx), (error) => error instanceof StepBlocked)
})

test('workspaceBuildStep rebuilds packages after generate, like the root yarn build', async () => {
  const calls = []
  await workspaceBuildStep.apply({ repoRoot: makeFakeRepo(), runYarnImpl: (_ctx, args) => calls.push(args.join(' ')) })
  assert.deepEqual(calls, ['build:packages', 'generate', 'build:packages'])
})

test('workspaceBuildStep only converges once core dist/generated exists, not just the cli binary', async () => {
  const repo = makeFakeRepo()
  const ctx = { repoRoot: repo }
  const writeArtifact = (...segments) => {
    fs.mkdirSync(path.join(repo, ...segments.slice(0, -1)), { recursive: true })
    fs.writeFileSync(path.join(repo, ...segments), '')
  }

  writeArtifact('packages', 'cli', 'dist', 'bin.js')
  assert.equal((await workspaceBuildStep.check(ctx)).ok, false)

  writeArtifact('packages', 'core', 'dist', 'generated', 'entities.ids.generated.js')
  assert.equal((await workspaceBuildStep.check(ctx)).ok, true)

  assert.equal((await workspaceBuildStep.check({ ...ctx, installChanged: true })).ok, false)
})

test('removeLeftoverComposeResources sweeps fixed-name containers and volumes down cannot see', () => {
  const calls = []
  const runComposeImpl = () => ({
    status: 0,
    stdout: JSON.stringify({
      services: { postgres: { container_name: 'mercato-postgres' } },
      volumes: { postgres_data: { name: 'mercato-postgres-data' } },
    }),
  })
  const runCaptureImpl = (command, args) => {
    const key = args.join(' ')
    calls.push(key)
    if (key === 'ps -a --format {{.Names}}') return { status: 0, stdout: 'mercato-postgres\nunrelated-container\n' }
    if (key === 'volume ls --format {{.Name}}') return { status: 0, stdout: 'mercato-postgres-data\nunrelated-volume\n' }
    return { status: 0, stdout: '' }
  }
  const clean = removeLeftoverComposeResources('/repo', { runComposeImpl, runCaptureImpl, log: () => {}, warn: () => {} })
  assert.equal(clean, true)
  assert.ok(calls.includes('rm -f mercato-postgres'))
  assert.ok(calls.includes('volume rm mercato-postgres-data'))
  assert.ok(!calls.some((key) => key.includes('unrelated')))
})

test('removeLeftoverComposeResources reports in-use volumes with their holders and returns false', () => {
  const warnings = []
  const runComposeImpl = () => ({
    status: 0,
    stdout: JSON.stringify({ services: {}, volumes: { postgres_data: { name: 'mercato-postgres-data' } } }),
  })
  const runCaptureImpl = (command, args) => {
    const key = args.join(' ')
    if (key === 'ps -a --format {{.Names}}') return { status: 0, stdout: '' }
    if (key === 'volume ls --format {{.Name}}') return { status: 0, stdout: 'mercato-postgres-data\n' }
    if (key === 'volume rm mercato-postgres-data') return { status: 1, stderr: 'volume is in use' }
    if (key.startsWith('ps -a --filter')) return { status: 0, stdout: 'old-checkout-postgres\n' }
    return { status: 0, stdout: '' }
  }
  const clean = removeLeftoverComposeResources('/repo', { runComposeImpl, runCaptureImpl, log: () => {}, warn: (line) => warnings.push(line) })
  assert.equal(clean, false)
  assert.ok(warnings.some((line) => line.includes('old-checkout-postgres')))
})

test('detectHostGateway prefers the default pin, falls back to host IPs, and reports unreachable', () => {
  const pinOk = detectHostGateway(3001, { probeImpl: () => ({ ran: true, mcpAnswered: true, output: '{"status":"ok"}' }), candidates: [] })
  assert.deepEqual(pinOk, { status: 'pin-ok' })

  const probes = []
  const secondCandidateWins = detectHostGateway(3001, {
    probeImpl: (port, addHost) => {
      probes.push(addHost)
      return { ran: true, mcpAnswered: addHost === 'host.docker.internal:172.20.0.1', output: '' }
    },
    candidates: ['192.168.1.10', '172.20.0.1'],
  })
  assert.deepEqual(secondCandidateWins, { status: 'use-ip', ip: '172.20.0.1' })
  assert.deepEqual(probes, ['host.docker.internal:host-gateway', 'host.docker.internal:192.168.1.10', 'host.docker.internal:172.20.0.1'])

  const unreachable = detectHostGateway(3001, { probeImpl: () => ({ ran: true, mcpAnswered: false, output: '' }), candidates: ['192.168.1.10'] })
  assert.deepEqual(unreachable, { status: 'unreachable' })

  const pullBlocked = detectHostGateway(3001, {
    probeImpl: () => ({ ran: true, mcpAnswered: false, output: 'Unable to find image busybox:1.37 locally' }),
    candidates: ['192.168.1.10'],
  })
  assert.deepEqual(pullBlocked, { status: 'skip' })
})

test('hostIpCandidates lists external IPv4s with WSL adapters first', () => {
  const candidates = hostIpCandidates({
    'Ethernet': [{ family: 'IPv4', internal: false, address: '192.168.1.10' }],
    'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv4', internal: false, address: '172.20.0.1' }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  })
  assert.deepEqual(candidates, ['172.20.0.1', '192.168.1.10'])
})

test('defenderExclusionCovers matches the repo or an ancestor, case-insensitively', () => {
  assert.equal(defenderExclusionCovers('C:\\dev\\open-mercato', ['C:\\dev']), true)
  assert.equal(defenderExclusionCovers('C:\\dev\\open-mercato', ['c:\\DEV\\open-mercato\\']), true)
  assert.equal(defenderExclusionCovers('C:\\dev\\open-mercato', ['C:/dev/open-mercato']), true)
  assert.equal(defenderExclusionCovers('C:\\dev\\open-mercato', ['C:\\dev\\open']), false)
  assert.equal(defenderExclusionCovers('C:\\dev\\open-mercato', ['D:\\other', null, '']), false)
  assert.equal(defenderExclusionCovers('C:\\dev\\open-mercato', []), false)
})

function makeFakeAppRepo() {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(
    path.join(repo, 'apps', 'mercato', '.env.example'),
    'DATABASE_URL=postgres://postgres:postgres@localhost:5432/open-mercato\nJWT_SECRET=change-me\nAUTH_SECRET=change-me\nLOOKUP_HASH_PEPPER=change-me\n',
  )
  return repo
}

test('ensureEnvFiles keeps dev bootstrap defaults separate from operator credentials', () => {
  const repo = makeFakeAppRepo()
  ensureEnvFiles(repo, { log: () => {}, warn: () => {} })
  assert.equal(readEnvValue(path.join(repo, '.env'), 'POSTGRES_PASSWORD'), 'postgres')
  for (const envFile of [path.join(repo, '.env'), path.join(repo, 'apps', 'mercato', '.env')]) {
    assert.equal(readEnvValue(envFile, 'OM_INIT_DEV_FALLBACK_EMAIL'), 'superadmin@acme.com')
    assert.equal(readEnvValue(envFile, 'OM_INIT_DEV_FALLBACK_PASSWORD'), 'secret')
    assert.equal(readEnvValue(envFile, 'OM_INIT_SUPERADMIN_EMAIL'), null)
    assert.equal(readEnvValue(envFile, 'OM_INIT_SUPERADMIN_PASSWORD'), null)
  }
  // The .env.example default says localhost, which breaks on Windows (::1).
  assert.equal(
    readEnvValue(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL'),
    'postgres://postgres:postgres@127.0.0.1:5432/open-mercato',
  )
})

test('ensureEnvFiles gives the app and the OpenCode service the same stable credential', () => {
  const repo = makeFakeAppRepo()
  const options = { env: {}, log: () => {}, warn: () => {} }
  const setup = ensureEnvFiles(repo, options)
  const password = readEnvValue(setup.rootEnv, 'OPENCODE_PASSWORD')
  assert.match(password ?? '', /^[a-f0-9]{64}$/)
  assert.equal(readEnvValue(setup.appEnv, 'OPENCODE_PASSWORD'), password)
  assert.equal(setup.openCodePasswordChanged, true)
  assert.equal(ensureEnvFiles(repo, options).openCodePasswordChanged, false)
  assert.equal(readEnvValue(setup.rootEnv, 'OPENCODE_PASSWORD'), password)
})

test('the starter rejects mismatched saved OpenCode passwords without overwriting or revealing either', () => {
  const repo = makeFakeAppRepo()
  const rootEnv = path.join(repo, '.env')
  const appEnv = path.join(repo, 'apps', 'mercato', '.env')
  const composePassword = 'test-only-compose-password'
  const appPassword = 'test-only-app-password'
  const composeText = `OPENCODE_PASSWORD=${composePassword}\n`
  const appText = `OPENCODE_PASSWORD=${appPassword}\n`
  fs.writeFileSync(rootEnv, composeText)
  fs.writeFileSync(appEnv, appText)

  assert.throws(() => ensureOpenCodePassword(repo, {}), (error) => {
    assert.match(error.message, /OPENCODE_PASSWORD differs between \.env and apps\/mercato\/\.env/)
    assert.ok(!error.message.includes(composePassword))
    assert.ok(!error.message.includes(appPassword))
    return true
  })
  assert.equal(ensureOpenCodePassword(repo, { OPENCODE_PASSWORD: 'test-only-shell-override' }), false)
  assert.equal(fs.readFileSync(rootEnv, 'utf8'), composeText)
  assert.equal(fs.readFileSync(appEnv, 'utf8'), appText)
})

test('the starter restricts existing env files before adding a shared OpenCode password', { skip: process.platform === 'win32' }, (context) => {
  const repo = makeFakeAppRepo()
  context.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const files = [path.join(repo, '.env'), path.join(repo, 'apps', 'mercato', '.env')]
  for (const file of files) {
    fs.writeFileSync(file, 'OTHER=keep\n')
    fs.chmodSync(file, 0o644)
  }

  ensureOpenCodePassword(repo, {})

  for (const file of files) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(readEnvValue(file, 'OTHER'), 'keep')
    assert.match(readEnvValue(file, 'OPENCODE_PASSWORD'), /^[a-f0-9]{64}$/)
  }
})

test('starter OpenCode probes authenticate status and startup while other probes stay unchanged', async (context) => {
  const repo = makeFakeRepo()
  context.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  assert.deepEqual(openCodeProbeOptions(repo, {}), {})
  fs.writeFileSync(path.join(repo, '.env'), "OPENCODE_PASSWORD='test-only:dotenv password'\nOPENCODE_PORT=4098\n")
  const dotenvAuthorization = `Basic ${Buffer.from('opencode:test-only:dotenv password').toString('base64')}`
  const shellAuthorization = `Basic ${Buffer.from('opencode:test-only-shell-password').toString('base64')}`
  const requests = new Map()
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.set(url, options)
    if (url.endsWith('/status')) return Response.json({})
    return new Response('connected')
  })

  const status = await collectStatus(repo, { env: {}, runCompose: () => ({ stdout: '[]' }) })
  assert.equal(status.opencodeUp, true)
  assert.equal(status.urls.opencodeHealth, 'http://127.0.0.1:4098/global/health')
  assert.equal(requests.get(status.urls.opencodeHealth).headers.Authorization, dotenvAuthorization)
  assert.equal(requests.get(status.urls.opencodeHealth).redirect, 'error')
  assert.equal(requests.get(status.urls.app).headers, undefined)
  assert.equal(requests.get(status.urls.mcpHealth).headers, undefined)

  const request = openCodeProbeOptions(repo, { OPENCODE_PASSWORD: 'test-only-shell-password' })
  const ready = await waitForHttp(status.urls.opencodeMcpStatus, {
    request,
    validate: (body) => body === 'connected',
  })
  assert.equal(ready, true)
  assert.equal(requests.get(status.urls.opencodeMcpStatus).headers.Authorization, shellAuthorization)
  assert.equal(requests.get(status.urls.opencodeMcpStatus).redirect, 'error')
})

test('ensureEnvFiles gives the app .env the same generated tenant encryption key as the compose .env', () => {
  const repo = makeFakeAppRepo()
  fs.appendFileSync(path.join(repo, 'apps', 'mercato', '.env.example'), 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n')
  ensureEnvFiles(repo, { log: () => {}, warn: () => {} })
  const rootKey = readEnvValue(path.join(repo, '.env'), 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
  assert.ok(rootKey && Buffer.byteLength(rootKey) >= 32)
  assert.equal(readEnvValue(path.join(repo, 'apps', 'mercato', '.env'), 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'), rootKey)
})

test('ensureEnvFiles never overwrites credentials already present in .env', () => {
  const repo = makeFakeAppRepo()
  fs.writeFileSync(path.join(repo, '.env'), 'POSTGRES_PASSWORD=custom-pass\nOM_INIT_SUPERADMIN_PASSWORD=custom-admin\n')
  ensureEnvFiles(repo, { log: () => {}, warn: () => {} })
  assert.equal(readEnvValue(path.join(repo, '.env'), 'POSTGRES_PASSWORD'), 'custom-pass')
  assert.equal(readEnvValue(path.join(repo, '.env'), 'OM_INIT_SUPERADMIN_PASSWORD'), 'custom-admin')
  assert.equal(readEnvValue(path.join(repo, 'apps', 'mercato', '.env'), 'OM_INIT_SUPERADMIN_PASSWORD'), 'custom-admin')
  assert.equal(
    readEnvValue(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL'),
    'postgres://postgres:custom-pass@127.0.0.1:5432/open-mercato',
  )
})

test('probePostgresCredentials probes the container IP (not loopback) and classifies password mismatches', () => {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(
    path.join(repo, 'apps', 'mercato', '.env'),
    "DATABASE_URL=postgres://app:s3c%40ret@127.0.0.1:5432/open-mercato\n",
  )
  const ctx = { repoRoot: repo }

  let seenArgs
  const okCompose = (root, args) => {
    seenArgs = args
    return { status: 0, stdout: '1\n', stderr: '' }
  }
  assert.equal(probePostgresCredentials(ctx, { runComposeImpl: okCompose }), 'ok')
  // Credentials ride in -e env vars (URL-decoded), never in the shell string.
  assert.ok(seenArgs.includes('PGPASSWORD=s3c@ret'))
  assert.ok(seenArgs.includes('PGUSER=app'))
  const shellCmd = seenArgs[seenArgs.length - 1]
  assert.match(shellCmd, /hostname -i/)
  assert.doesNotMatch(shellCmd, /127\.0\.0\.1/)
  assert.doesNotMatch(shellCmd, /s3c@ret/)

  const authFailCompose = () => ({ status: 2, stdout: '', stderr: 'psql: error: FATAL:  password authentication failed for user "app"' })
  assert.equal(probePostgresCredentials(ctx, { runComposeImpl: authFailCompose }), 'auth-failed')

  const downCompose = () => ({ status: 1, stdout: '', stderr: 'service "postgres" is not running' })
  assert.equal(probePostgresCredentials(ctx, { runComposeImpl: downCompose }), null)

  const throwingCompose = () => {
    throw new Error('docker compose could not be executed')
  }
  assert.equal(probePostgresCredentials(ctx, { runComposeImpl: throwingCompose }), null)

  // No app .env at all: no verdict, never a block.
  assert.equal(probePostgresCredentials({ repoRoot: makeFakeRepo() }, { runComposeImpl: okCompose }), null)
})

test('databaseIsInitialized reads the seeded-users probe and tolerates a missing table or a down probe', () => {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/open-mercato\n')
  const ctx = { repoRoot: repo }

  assert.equal(databaseIsInitialized(ctx, { runComposeImpl: () => ({ status: 0, stdout: '3\n' }) }), true)
  assert.equal(databaseIsInitialized(ctx, { runComposeImpl: () => ({ status: 0, stdout: '0\n' }) }), false)
  // to_regclass guard returns -1 when the users table does not exist yet.
  assert.equal(databaseIsInitialized(ctx, { runComposeImpl: () => ({ status: 0, stdout: '-1\n' }) }), false)
  assert.equal(databaseIsInitialized(ctx, { runComposeImpl: () => ({ status: 1, stdout: '' }) }), null)
  assert.equal(databaseIsInitialized(ctx, { runComposeImpl: () => { throw new Error('down') } }), null)
})

function fakeDockerProbe(responses) {
  const calls = []
  const probe = (args) => {
    calls.push(args.join(' '))
    return responses[args[0]] ?? { status: 0, stdout: '' }
  }
  return { probe, calls }
}

test('detectDockerRuntime distinguishes missing CLI, missing compose, stopped daemon, no permission and a hung daemon', () => {
  const missingCli = fakeDockerProbe({ '--version': { error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) } })
  assert.equal(detectDockerRuntime({ probe: missingCli.probe }).code, 'cli-missing')
  assert.deepEqual(missingCli.calls, ['--version'])

  assert.equal(detectDockerRuntime(fakeDockerProbe({ compose: { status: 1, stderr: "docker: 'compose' is not a docker command." } })).code, 'compose-missing')
  assert.equal(detectDockerRuntime(fakeDockerProbe({ info: { status: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' } })).code, 'daemon-stopped')
  assert.equal(detectDockerRuntime(fakeDockerProbe({ info: { status: 1, stderr: 'permission denied while trying to connect to the Docker daemon socket' } })).code, 'daemon-permission')
  assert.equal(detectDockerRuntime(fakeDockerProbe({ info: { error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) } })).code, 'daemon-unresponsive')

  const ok = detectDockerRuntime(fakeDockerProbe({ info: { status: 0, stdout: '27.3.1\n' } }))
  assert.equal(ok.ok, true)
  assert.equal(ok.serverVersion, '27.3.1')
})

test('detectDocker keeps the human reason for doctor and adds the problem code', () => {
  const stopped = detectDocker(fakeDockerProbe({ info: { status: 1, stderr: 'Cannot connect to the Docker daemon' } }))
  assert.deepEqual(stopped, { ok: false, code: 'daemon-stopped', reason: 'docker engine not running' })
})

test('formatInfraProblem explains the fix and always offers the --no-infra opt-out', () => {
  for (const code of ['cli-missing', 'compose-missing', 'daemon-stopped', 'daemon-unresponsive', 'daemon-permission', 'compose-failed']) {
    const lines = formatInfraProblem({ code }, { platform: 'linux', wsl: false })
    assert.ok(lines.length >= 3, code)
    assert.match(lines.join('\n'), /yarn setup --no-infra/, code)
  }
  assert.match(formatInfraProblem({ code: 'cli-missing' }, { platform: 'darwin' }).join('\n'), /never installs Docker/)
  assert.match(formatInfraProblem({ code: 'daemon-stopped' }, { platform: 'linux', wsl: false }).join('\n'), /systemctl start docker/)
  const ports = formatInfraProblem({ code: 'port-conflict', ports: [{ service: 'postgres', port: 5432, envKey: 'POSTGRES_PORT' }] }).join('\n')
  assert.match(ports, /Port 5432 \(postgres\) is already in use/)
  assert.match(ports, /POSTGRES_PORT in \.env/)
  const unhealthy = formatInfraProblem({ code: 'unhealthy', services: [{ service: 'meilisearch', state: 'running', health: 'unhealthy' }], logsCommand: 'docker compose logs meilisearch' }).join('\n')
  assert.match(unhealthy, /meilisearch: running \(unhealthy\)/)
  assert.match(unhealthy, /docker compose logs meilisearch/)
})

test('findPortConflicts only probes services that are not already running in the project', async () => {
  const probed = []
  const conflicts = await findPortConflicts([
    { service: 'postgres', port: 5432, envKey: 'POSTGRES_PORT' },
    { service: 'redis', port: 6379, envKey: 'REDIS_PORT' },
  ], { running: new Set(['postgres']), probe: async (port) => { probed.push(port); return true } })
  assert.deepEqual(probed, [6379])
  assert.deepEqual(conflicts.map((entry) => entry.service), ['redis'])
})

test('findUnhealthyServices flags missing, exited and failing-healthcheck services', () => {
  const entries = parseComposePsOutput([
    JSON.stringify({ Service: 'postgres', State: 'running', Health: 'healthy' }),
    JSON.stringify({ Service: 'redis', State: 'exited', Health: '' }),
    JSON.stringify({ Service: 'meilisearch', State: 'running', Health: 'unhealthy' }),
    JSON.stringify({ Service: 'opencode', State: 'running', Health: '' }),
  ].join('\n'))
  assert.deepEqual(findUnhealthyServices(entries, ['postgres', 'redis', 'meilisearch', 'opencode', 'keycloak']).map((entry) => entry.service), ['redis', 'meilisearch', 'keycloak'])
})

function fakeComposeSpawn({ psBefore = [], psAfter = psBefore, upStatus = 0 } = {}) {
  const calls = []
  let upRan = false
  const spawnSyncImpl = (command, args) => {
    calls.push(args.join(' '))
    if (args.includes('ps')) return { status: 0, stdout: (upRan ? psAfter : psBefore).map((entry) => JSON.stringify(entry)).join('\n') }
    if (args.includes('up')) {
      upRan = true
      return { status: upStatus }
    }
    return { status: 0, stdout: '' }
  }
  return { spawnSyncImpl, calls }
}

const SERVICES = [
  { service: 'postgres', port: 5432, envKey: 'POSTGRES_PORT' },
  { service: 'redis', port: 6379, envKey: 'REDIS_PORT' },
]

test('startInfraServices stops before compose up when the runtime or a port is not usable', async () => {
  const stopped = fakeComposeSpawn()
  const noDaemon = await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES, spawnSyncImpl: stopped.spawnSyncImpl,
    detect: () => ({ ok: false, code: 'daemon-stopped', detail: 'docker engine not running' }), log: () => {},
  })
  assert.equal(noDaemon.problem.code, 'daemon-stopped')
  assert.deepEqual(stopped.calls, [])

  const busy = fakeComposeSpawn()
  const conflict = await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES, spawnSyncImpl: busy.spawnSyncImpl,
    detect: () => ({ ok: true }), portProbe: async (port) => port === 5432, log: () => {},
  })
  assert.equal(conflict.problem.code, 'port-conflict')
  assert.deepEqual(conflict.problem.ports.map((entry) => entry.port), [5432])
  assert.ok(!busy.calls.some((call) => call.includes(' up ') || call.startsWith('up')))
})

test('startInfraServices reuses running containers, waits on health, and never removes volumes', async () => {
  const fake = fakeComposeSpawn({ psBefore: [{ Service: 'postgres', State: 'running', Health: 'healthy' }] })
  const logs = []
  const outcome = await startInfraServices({
    composeArgs: (extra) => ['compose', '-f', 'x.yml', ...extra], services: SERVICES, upArgs: ['--profile', 'agents'],
    spawnSyncImpl: fake.spawnSyncImpl, detect: () => ({ ok: true }), portProbe: async () => false, log: (line) => logs.push(line),
  })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.reused, ['postgres'])
  assert.ok(fake.calls.includes('compose -f x.yml --profile agents up -d --wait'))
  assert.ok(!fake.calls.some((call) => /down|--volumes|\brm\b/.test(call)))
  assert.match(logs.join('\n'), /reusing running containers: postgres/)
})

test('startInfraServices runs slow preparation only after the cheap checks pass and before compose up', async () => {
  const order = []
  const fake = fakeComposeSpawn()
  const spawnSyncImpl = (command, args, options) => {
    if (args.includes('up')) order.push('up')
    return fake.spawnSyncImpl(command, args, options)
  }
  await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES, spawnSyncImpl,
    detect: () => ({ ok: true }), portProbe: async () => false, beforeUp: () => order.push('prepare'), log: () => {},
  })
  assert.deepEqual(order, ['prepare', 'up'])

  const skipped = []
  await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES, spawnSyncImpl: fakeComposeSpawn().spawnSyncImpl,
    detect: () => ({ ok: true }), portProbe: async () => true, beforeUp: () => skipped.push('prepare'), log: () => {},
  })
  assert.deepEqual(skipped, [])
})

test('startInfraServices reports which services failed their healthcheck after compose up fails', async () => {
  const fake = fakeComposeSpawn({ upStatus: 1, psAfter: [
    { Service: 'postgres', State: 'running', Health: 'healthy' },
    { Service: 'redis', State: 'running', Health: 'unhealthy' },
  ] })
  const outcome = await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES,
    spawnSyncImpl: fake.spawnSyncImpl, detect: () => ({ ok: true }), portProbe: async () => false, log: () => {},
  })
  assert.equal(outcome.problem.code, 'unhealthy')
  assert.deepEqual(outcome.problem.services.map((entry) => entry.service), ['redis'])
  assert.equal(outcome.problem.logsCommand, 'docker compose logs redis')

  const opaque = fakeComposeSpawn({ upStatus: 1, psAfter: [
    { Service: 'postgres', State: 'running', Health: 'healthy' },
    { Service: 'redis', State: 'running', Health: 'healthy' },
  ] })
  const failed = await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES,
    spawnSyncImpl: opaque.spawnSyncImpl, detect: () => ({ ok: true }), portProbe: async () => false, log: () => {},
  })
  assert.equal(failed.problem.code, 'compose-failed')
})

test('--no-infra: database probes return no verdict without invoking docker compose', () => {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL=postgres://me:pw@db.example.com:5432/app\n')
  const ctx = { repoRoot: repo, flags: { noInfra: true } }
  const forbidden = () => { throw new Error('docker compose must not run with --no-infra') }
  assert.equal(readAppliedMigrationModules(ctx, { runComposeImpl: forbidden }), null)
  assert.equal(probePostgresCredentials(ctx, { runComposeImpl: forbidden }), null)
  assert.equal(databaseIsInitialized(ctx, { runComposeImpl: forbidden }), null)
})

test('--no-infra: the container runtime, host gateway and infra steps are skipped and the dev runtime gets the flag', () => {
  const ctx = { mode: 'hybrid', flags: { noInfra: true } }
  assert.equal(containerRuntimeStep.appliesTo(ctx), false)
  assert.equal(hostGatewayStep.appliesTo(ctx), false)
  assert.equal(infraUpStep.appliesTo(ctx), false)
  assert.equal(infraUpStep.appliesTo({ mode: 'hybrid', flags: { noInfra: false } }), true)

  assert.deepEqual(devRuntimeArgs(['--verbose'], { noInfra: true }), ['--verbose', '--no-infra'])
  assert.deepEqual(devRuntimeArgs(['--no-infra'], { noInfra: true }), ['--no-infra'])
  assert.deepEqual(devRuntimeArgs(['--verbose'], { noInfra: false }), ['--verbose'])
})

test('--no-infra overrides explicit and remembered docker modes for the current run', () => {
  const explicitMode = 'docker'
  const rememberedMode = 'docker'
  assert.equal(resolveUpMode(explicitMode, { noInfra: true }), 'hybrid')
  assert.equal(resolveUpMode(rememberedMode, { noInfra: true }), 'hybrid')
  assert.equal(resolveUpMode('docker', { noInfra: false }), 'docker')
  assert.equal(resolveUpMode('hybrid', { noInfra: true }), 'hybrid')
})

test('monorepo infra reports an external DATABASE_URL before starting local containers', async () => {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL=postgres://me:pw@db.example.com:5432/shared\n')
  const lines = []
  const outcome = await startInfra(repo, {
    env: {},
    log: (line) => lines.push(String(line)),
    startImpl: async () => ({ ok: true }),
  })
  assert.equal(outcome.ok, true)
  assert.equal(externalDatabaseHost(repo, {}), 'db.example.com')
  assert.match(lines.join('\n'), /DATABASE_URL points at db\.example\.com; it is kept as is/)
  assert.match(lines.join('\n'), /--no-infra/)
})

test('an automatic infra failure stops the pipeline before the database step', async () => {
  const order = []
  const ctx = quietCtx({
    mode: 'hybrid',
    flags: { noInfra: false, profiles: [] },
    ensureOpencodeImageImpl: () => order.push('opencode-image'),
    startInfraImpl: async (repoRoot, { beforeUp }) => {
      assert.equal(typeof beforeUp, 'function')
      order.push('infra')
      return { ok: false, problem: { code: 'port-conflict', ports: [{ service: 'postgres', port: 5432, envKey: 'POSTGRES_PORT' }] } }
    },
  })
  const lines = []
  ctx.log = (line) => lines.push(String(line))
  const outcome = await runSteps([
    { ...infraUpStep, async check() { return { ok: false, detail: 'starting: postgres' } } },
    { id: 'database', title: 'Database', async check() { order.push('database'); return { ok: false } }, async apply() {} },
  ], ctx)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failedStep, 'infra-up')
  assert.deepEqual(order, ['infra'], 'a failed preflight never pulls or builds the OpenCode image')
  assert.match(lines.join('\n'), /Port 5432 \(postgres\) is already in use/)
  assert.match(lines.join('\n'), /yarn setup --no-infra/)
})

test('root package.json exposes yarn setup through the starter while keeping om, infra and dev entries', () => {
  const rootPackage = JSON.parse(fs.readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'))
  assert.equal(rootPackage.scripts.setup, 'node packages/starter/bin/om-start.mjs up')
  assert.equal(rootPackage.scripts.om, 'node packages/starter/bin/om-start.mjs')
  assert.equal(rootPackage.scripts['infra:up'], 'node packages/starter/bin/om-start.mjs infra up')
  assert.equal(rootPackage.scripts['infra:down'], 'node packages/starter/bin/om-start.mjs infra down')
  assert.ok(rootPackage.scripts.dev)
  assert.ok(rootPackage.scripts['dev:greenfield'])
})

test('the generated-app copy of the infra preflight is byte-identical to the starter module', () => {
  const source = fs.readFileSync(new URL('../infra-preflight.mjs', import.meta.url))
  const mirror = fs.readFileSync(new URL('../../../create-app/template/scripts/dev-infra-preflight.mjs', import.meta.url))
  assert.ok(source.equals(mirror), 'run yarn template:sync:fix')
})

test('WSL users are sent to Docker Desktop WSL integration instead of installing a second engine', () => {
  assert.equal(detectWsl({ env: { WSL_DISTRO_NAME: 'Ubuntu' }, readFile: () => '' }), true)
  assert.equal(detectWsl({ env: {}, readFile: () => 'Linux version 5.15.153.1-microsoft-standard-WSL2' }), true)
  assert.equal(detectWsl({ env: {}, readFile: () => 'Linux version 6.8.0-45-generic (buildd@lcy02)' }), false)
  assert.equal(detectWsl({ env: {}, readFile: () => { throw new Error('ENOENT') } }), false)

  const missing = formatInfraProblem({ code: 'cli-missing' }, { platform: 'linux', wsl: true }).join('\n')
  assert.match(missing, /WSL integration/)
  assert.doesNotMatch(missing, /Install Docker Engine with the compose plugin/)
  assert.match(formatInfraProblem({ code: 'daemon-stopped' }, { platform: 'linux', wsl: true }).join('\n'), /Docker Desktop on Windows/)
  assert.match(formatInfraProblem({ code: 'cli-missing' }, { platform: 'linux', wsl: false }).join('\n'), /Install Docker Engine/)
})

test('compose failures point at port allocation errors, with the reserved-range check on Windows', () => {
  const linux = formatInfraProblem({ code: 'compose-failed' }, { platform: 'linux', wsl: false }).join('\n')
  assert.match(linux, /port is already allocated/)
  assert.doesNotMatch(linux, /excludedportrange/)
  assert.match(formatInfraProblem({ code: 'compose-failed' }, { platform: 'win32' }).join('\n'), /excludedportrange/)
})

test('monorepo port conflicts name apps/mercato/.env and the fixed mercato-* container names', () => {
  const problem = { code: 'port-conflict', ports: [{ service: 'postgres', port: 5432, envKey: 'POSTGRES_PORT' }] }
  const monorepo = describeInfraProblem(problem, { platform: 'darwin' }).join('\n')
  assert.match(monorepo, /DATABASE_URL \(apps\/mercato\/\.env\)/)
  assert.match(monorepo, /MERCATO_STACK/)
  assert.match(monorepo, /yarn setup --no-infra/)
  const standalone = formatInfraProblem(problem, { platform: 'darwin' }).join('\n')
  assert.match(standalone, /DATABASE_URL \(\.env\)/)
  assert.doesNotMatch(standalone, /MERCATO_STACK/)
})

test('startInfraServices skips the port check when compose ps fails instead of blaming our own containers', async () => {
  const calls = []
  const logs = []
  const spawnSyncImpl = (command, args) => {
    calls.push(args.join(' '))
    if (args.includes('ps')) return { status: 1, stdout: '', stderr: 'invalid interpolation format' }
    if (args.includes('up')) return { status: 1 }
    return { status: 0, stdout: '' }
  }
  const probed = []
  const outcome = await startInfraServices({
    composeArgs: (extra) => ['compose', ...extra], services: SERVICES, spawnSyncImpl,
    detect: () => ({ ok: true }), portProbe: async (port) => { probed.push(port); return true }, log: (line) => logs.push(line),
  })
  assert.deepEqual(probed, [])
  assert.equal(outcome.problem.code, 'compose-failed')
  assert.ok(calls.some((call) => call.includes('up -d --wait')))
  assert.match(logs.join('\n'), /skipping the port check/)
})

test('infraUpStep.check only converges once every container is healthy, not merely running', async () => {
  const psWith = (entries) => () => ({ status: 0, stdout: entries.map((entry) => JSON.stringify(entry)).join('\n') })
  const healthy = [
    { Service: 'postgres', State: 'running', Health: 'healthy' },
    { Service: 'redis', State: 'running', Health: 'healthy' },
    { Service: 'meilisearch', State: 'running', Health: 'healthy' },
    { Service: 'opencode', State: 'running', Health: '' },
  ]
  const ready = await infraUpStep.check({ repoRoot: '/repo', flags: {}, runComposeImpl: psWith(healthy) })
  assert.equal(ready.ok, true)

  const ctx = { repoRoot: '/repo', flags: {}, runComposeImpl: psWith([{ ...healthy[0], Health: 'starting' }, ...healthy.slice(1)]) }
  const starting = await infraUpStep.check(ctx)
  assert.equal(starting.ok, false)
  assert.deepEqual(ctx.infraMissing, ['postgres'])
  assert.match(starting.detail, /postgres \(starting\)/)
})

test('starter retries OpenCode reconciliation after a failed start and stops on a credential mismatch', async () => {
  const repoRoot = makeFakeAppRepo()
  const rootEnv = path.join(repoRoot, '.env')
  const appEnv = path.join(repoRoot, 'apps', 'mercato', '.env')
  const calls = []
  let firstStartup = true
  const running = ['postgres', 'redis', 'meilisearch', 'opencode'].map((service) => ({
    Service: service, State: 'running', Health: 'healthy',
  }))
  const ctx = quietCtx({
    repoRoot,
    mode: 'hybrid',
    env: {},
    runComposeImpl() {
      calls.push('inspect')
      return { status: 0, stdout: JSON.stringify(running) }
    },
    async startInfraImpl() {
      calls.push('reconcile')
      const credential = readEnvValue(rootEnv, 'OPENCODE_PASSWORD')
      assert.match(credential ?? '', /^[a-f0-9]{64}$/)
      assert.equal(readEnvValue(appEnv, 'OPENCODE_PASSWORD'), credential)
      if (firstStartup) {
        firstStartup = false
        return { ok: false, problem: { code: 'compose-failed' } }
      }
      return { ok: true }
    },
  })
  const steps = [envFilesStep, infraUpStep]

  try {
    assert.deepEqual(await runSteps(steps, ctx), { ok: false, failedStep: 'infra-up' })
    assert.deepEqual(calls, ['inspect', 'reconcile'])

    assert.deepEqual(await runSteps(steps, ctx), { ok: true })
    assert.deepEqual(calls, ['inspect', 'reconcile', 'inspect', 'reconcile'])

    assert.deepEqual(await runSteps(steps, ctx), { ok: true })
    assert.deepEqual(calls, ['inspect', 'reconcile', 'inspect', 'reconcile', 'inspect'])

    const rootText = fs.readFileSync(rootEnv, 'utf8')
    setEnvValue(appEnv, 'OPENCODE_PASSWORD', 'different-test-only-secret')
    const appText = fs.readFileSync(appEnv, 'utf8')
    assert.deepEqual(await runSteps(steps, ctx), { ok: false, failedStep: 'env-files' })
    assert.deepEqual(calls, ['inspect', 'reconcile', 'inspect', 'reconcile', 'inspect'])
    assert.equal(fs.readFileSync(rootEnv, 'utf8'), rootText)
    assert.equal(fs.readFileSync(appEnv, 'utf8'), appText)
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('the database step initializes with --skip-if-initialized so a re-run never aborts on existing users', async () => {
  const repo = makeFakeRepo()
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'apps', 'mercato', '.env'), 'DATABASE_URL=postgres://me:pw@db.example.com:5432/shared\n')
  const invocations = []
  const ctx = quietCtx({
    repoRoot: repo,
    env: {},
    flags: { noInfra: true },
    logs: { raw() {}, suspend() {}, resume() {} },
    runStreamingImpl: (command, args, options) => {
      invocations.push({ command, args, env: options.env })
      return 0
    },
  })
  const checked = await databaseStep.check(ctx)
  assert.equal(checked.ok, false)
  await databaseStep.apply(ctx)
  assert.deepEqual(invocations.map((entry) => entry.args), [['db:migrate'], ['initialize', '--', '--skip-if-initialized']])
  assert.equal(invocations[1].env.OM_INIT_DEV_AUTOSTART, '1')
  assert.equal(Number(invocations[1].env.OM_INIT_SUMMARY_COLUMNS) + 3, process.stdout.columns || 80)
  assert.equal(invocations[1].env.OM_INIT_SUMMARY_COLOR, process.stdout.isTTY ? '1' : '0')

  invocations.length = 0
  const emptied = quietCtx({ ...ctx, dbReinitialize: true, env: { NO_COLOR: '1' } })
  await databaseStep.apply(emptied)
  assert.deepEqual(invocations.map((entry) => entry.args), [['db:migrate'], ['initialize']])
  assert.equal(invocations[1].env.OM_INIT_SUMMARY_COLOR, '0')
})

test('the database step hands the newly initialized demo account scope to the dev runtime', async (t) => {
  const repoRoot = makeFakeRepo()
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const appEnv = path.join(repoRoot, 'apps', 'mercato', '.env')
  fs.mkdirSync(path.dirname(appEnv), { recursive: true })
  setEnvValue(appEnv, 'DATABASE_URL', 'postgres://me:pw@db.example.com:5432/shared')
  const previousDemoEnv = {
    OM_LOGIN_DEMO_ACCOUNTS: '',
    OM_LOGIN_DEMO_TENANT_ID: crypto.randomUUID(),
    OM_LOGIN_DEMO_ORGANIZATION_ID: crypto.randomUUID(),
  }
  const initializedDemoEnv = {
    OM_LOGIN_DEMO_ACCOUNTS: 'true',
    OM_LOGIN_DEMO_TENANT_ID: crypto.randomUUID(),
    OM_LOGIN_DEMO_ORGANIZATION_ID: crypto.randomUUID(),
  }
  for (const [key, value] of Object.entries(previousDemoEnv)) setEnvValue(appEnv, key, value)
  const ctx = quietCtx({
    repoRoot,
    env: { KEEP: 'value' },
    flags: { noInfra: true },
    assertEncryptionCompatibleImpl: async ({ env }) => ({ status: 'empty', settings: { ...previousDemoEnv, ...env } }),
    runStreamingImpl: (_command, args) => {
      if (args[0] === 'initialize') {
        for (const [key, value] of Object.entries(initializedDemoEnv)) setEnvValue(appEnv, key, value)
      }
      return 0
    },
  })

  await databaseStep.check(ctx)
  await databaseStep.apply(ctx)

  assert.deepEqual(ctx.env, { KEEP: 'value', ...initializedDemoEnv })
})


test('service configuration uses app URLs and root Compose env before build and database', async () => {
  const repo = makeFakeRepo()
  let called
  let cleaned = false
  const ctx = {
    repoRoot: repo,
    mode: 'hybrid',
    flags: { serviceMode: 'ephemeral', noInfra: true },
    env: { KEEP: 'value' },
    log() {},
    company: { steps: { disable: [], extra: [] } },
    async configureServiceModeImpl(options) {
      called = options
      return { ok: true, env: { DATABASE_URL: 'postgres://temporary' }, cleanup: async () => { cleaned = true } }
    },
  }
  const steps = buildUpSteps(ctx).map((step) => step.id)
  assert.ok(steps.indexOf('service-configuration') > steps.indexOf('workspace-install'))
  assert.ok(steps.indexOf('service-configuration') < steps.indexOf('workspace-build'))
  assert.ok(steps.indexOf('service-configuration') < steps.indexOf('database'))
  await serviceConfigurationStep.apply(ctx)
  assert.equal(called.mode, 'ephemeral')
  assert.equal(called.projectDir, path.join(repo, 'apps', 'mercato'))
  assert.deepEqual(called.envFiles, [path.join(repo, '.env')])
  assert.deepEqual(called.services.map((service) => service.service), ['postgres', 'redis', 'meilisearch'])
  assert.equal(ctx.env.DATABASE_URL, 'postgres://temporary')
  assert.equal(ctx.env.KEEP, 'value')
  await ctx.cleanupServices()
  assert.equal(cleaned, true)
})

test('reuse and ephemeral service choices skip Compose-dependent steps', () => {
  for (const serviceMode of ['reuse', 'ephemeral']) {
    const ctx = { mode: 'hybrid', flags: { noInfra: true, serviceMode } }
    assert.equal(containerRuntimeStep.appliesTo(ctx), false)
    assert.equal(infraUpStep.appliesTo(ctx), false)
    assert.equal(hostGatewayStep.appliesTo(ctx), false)
    assert.deepEqual(devRuntimeArgs([], ctx.flags), ['--no-infra'])
  }
})

test('failed service configuration does not reach subsequent setup steps', async () => {
  let laterStepRan = false
  const outcome = await runSteps([serviceConfigurationStep, {
    id: 'database', title: 'database',
    async apply() { laterStepRan = true },
  }], {
    repoRoot: makeFakeRepo(), mode: 'hybrid', flags: { serviceMode: 'ephemeral' }, env: {}, log() {},
    async configureServiceModeImpl() { throw new Error('Docker unavailable') },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failedStep, 'service-configuration')
  assert.equal(laterStepRan, false)
})


test('cancelling an earlier asynchronous step prevents services and database setup', async () => {
  let servicesStarted = false
  let databaseRan = false
  const ctx = { repoRoot: makeFakeRepo(), mode: 'hybrid', flags: { serviceMode: 'ephemeral' }, env: {}, log() {}, cancelled: false,
    async configureServiceModeImpl() { servicesStarted = true; return { ok: true, env: {} } },
  }
  const outcome = await runSteps([
    { id: 'earlier', title: 'earlier', async apply(context) { await Promise.resolve(); context.cancelled = true } },
    serviceConfigurationStep,
    { id: 'database', title: 'database', async apply() { databaseRan = true } },
  ], ctx)
  assert.equal(outcome.ok, false)
  assert.equal(servicesStarted, false)
  assert.equal(databaseRan, false)
})

test('random-port reconfiguration reconverges healthy Compose services before database setup', async () => {
  const calls = []
  const ctx = quietCtx({
    repoRoot: makeFakeRepo(), mode: 'hybrid', flags: { serviceMode: 'random', profiles: [], noInfra: false }, env: {},
    async configureServiceModeImpl() { calls.push('configure'); return { ok: true, env: {} } },
    runComposeImpl() { return { status: 0, stdout: ['postgres', 'redis', 'meilisearch', 'opencode'].map((service) => JSON.stringify({ Service: service, State: 'running', Health: 'healthy' })).join('\n') } },
    async startInfraImpl() { calls.push('converge'); return { ok: true } },
  })
  const outcome = await runSteps([serviceConfigurationStep, infraUpStep, { id: 'database', title: 'database', async apply() { calls.push('database') } }], ctx)
  assert.equal(outcome.ok, true)
  assert.deepEqual(calls, ['configure', 'converge', 'database'])
})


test('credential verification runs after infrastructure and blocks database setup on rejection', async () => {
  const ctx = quietCtx({ repoRoot: makeFakeRepo(), mode: 'hybrid', flags: { serviceMode: 'reuse' }, env: {}, company: { steps: { disable: [], extra: [] } },
    async verifyServiceConnectionsImpl() { throw new Error('PostgreSQL rejected configured credentials; check DATABASE_URL in .env') },
  })
  const ids = buildUpSteps(ctx).map((step) => step.id)
  assert.ok(ids.indexOf('service-connections') > ids.indexOf('infra-up'))
  assert.ok(ids.indexOf('service-connections') < ids.indexOf('database'))
  let databaseRan = false
  const outcome = await runSteps([serviceConnectionsStep, { id: 'database', title: 'database', async apply() { databaseRan = true } }], ctx)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failedStep, 'service-connections')
  assert.equal(databaseRan, false)
})

test('infrastructure starting detail is separated from its step heading by a blank line', async () => {
  const messages = []
  await runSteps([{ id: 'infra-up', title: 'Infrastructure', check: async () => ({ ok: false, detail: 'starting: postgres' }), apply: async () => {} }], quietCtx({ log: (line) => messages.push(line) }))
  const detail = messages.findIndex((line) => line.includes('starting: postgres'))
  assert.ok(detail > 0)
  assert.equal(messages[detail - 1], '')
})

test('ensureEnvFiles populates PLATFORM_PORTAL_BASE_URL for compose.fullapp.dev.yml without overwriting custom values', async (t) => {
  const tempRepos = []
  const makeTrackedRepo = () => {
    const dir = makeFakeRepo()
    tempRepos.push(dir)
    return dir
  }
  t.after(() => {
    for (const dir of tempRepos) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  const repo = makeTrackedRepo()
  const { rootEnv } = ensureEnvFiles(repo, { log() {}, warn() {}, env: {} })
  assert.equal(readEnvValue(rootEnv, 'PLATFORM_PORTAL_BASE_URL'), 'http://localhost:3000')

  const customRepo = makeTrackedRepo()
  fs.writeFileSync(path.join(customRepo, '.env'), 'APP_PORT=3100\nPLATFORM_PORTAL_BASE_URL=https://portal.example.test\n')
  const customResult = ensureEnvFiles(customRepo, { log() {}, warn() {}, env: {} })
  assert.equal(readEnvValue(customResult.rootEnv, 'PLATFORM_PORTAL_BASE_URL'), 'https://portal.example.test')

  const emptyRepo = makeTrackedRepo()
  fs.writeFileSync(path.join(emptyRepo, '.env'), 'APP_PORT=3200\nPLATFORM_PORTAL_BASE_URL=\n')
  const emptyResult = ensureEnvFiles(emptyRepo, { log() {}, warn() {}, env: {} })
  assert.equal(readEnvValue(emptyResult.rootEnv, 'PLATFORM_PORTAL_BASE_URL'), 'http://localhost:3200')

  const customAppUrlRepo = makeTrackedRepo()
  fs.writeFileSync(path.join(customAppUrlRepo, '.env'), 'APP_URL=https://dev.shop.example.test\n')
  const customAppUrlResult = ensureEnvFiles(customAppUrlRepo, { log() {}, warn() {}, env: {} })
  assert.equal(readEnvValue(customAppUrlResult.rootEnv, 'PLATFORM_PORTAL_BASE_URL'), 'https://dev.shop.example.test')

  const presetRepo = makeTrackedRepo()
  const presetResult = ensureEnvFiles(presetRepo, {
    log() {},
    warn() {},
    env: {},
    extraDefaults: { PLATFORM_PORTAL_BASE_URL: 'https://portal.corp.example.test' },
  })
  assert.equal(readEnvValue(presetResult.rootEnv, 'PLATFORM_PORTAL_BASE_URL'), 'https://portal.corp.example.test')

  const composeBin = process.env.DOCKER_COMPOSE_BIN || 'docker'
  const composeArgs = process.env.DOCKER_COMPOSE_BIN ? [] : ['compose']
  const versionCheck = spawnSync(composeBin, [...composeArgs, 'version', '--short'], { encoding: 'utf8', timeout: 15_000 })
  const composeUnavailable = versionCheck.error?.code === 'ENOENT' || versionCheck.status !== 0
  const skipReason = composeUnavailable && !process.env.DOCKER_COMPOSE_BIN
    ? 'Docker Compose is unavailable; set DOCKER_COMPOSE_BIN to a standalone Compose binary'
    : false

  await t.test('renders starters/docker/compose.fullapp.dev.yml with generated root .env', { skip: skipReason }, () => {
    const monorepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
    const rendered = spawnSync(
      composeBin,
      [
        ...composeArgs,
        '--project-directory', monorepoRoot,
        '--env-file', rootEnv,
        '-f', path.join(monorepoRoot, 'starters/docker/compose.fullapp.dev.yml'),
        'config', '--format', 'json',
      ],
      {
        cwd: monorepoRoot,
        env: {
          PATH: process.env.PATH,
          ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
          ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
          ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        },
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    )
    assert.equal(rendered.status, 0, rendered.error?.message || rendered.stderr)
    const config = JSON.parse(rendered.stdout)
    assert.equal(config.services.app.environment.PLATFORM_PORTAL_BASE_URL, 'http://localhost:3000')
  })
})
