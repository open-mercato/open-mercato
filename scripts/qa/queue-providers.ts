import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import spawn from 'cross-spawn'
import type { StartedTestContainer } from 'testcontainers'
import { resolveDockerHostFromContext } from '../../packages/cli/src/lib/testing/runtime-utils'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const requireFromCli = createRequire(path.join(root, 'packages/cli/package.json'))
const requireFromRoot = createRequire(path.join(root, 'package.json'))
const redisImage = 'redis:7.4.2-alpine'
const browserSpec = 'apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-003-todo-bulk-progress.spec.ts'

type Provider = 'local' | 'bullmq'

const options = parseArgs({
  options: {
    provider: { type: 'string', default: 'all' },
    artifacts: { type: 'string', default: '.ai/qa/test-results/queue-providers' },
    'unit-only': { type: 'boolean', default: false },
    'browser-only': { type: 'boolean', default: false },
    'packed-only': { type: 'boolean', default: false },
    ipv6: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
})

function selectProviders(value: string): Provider[] {
  if (value === 'local' || value === 'bullmq') return [value]
  if (value === 'all') return ['local', 'bullmq']
  throw new Error('[internal] --provider must be local, bullmq, or all')
}

function waitForSuccess(child: ChildProcess, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`[internal] ${label} exited with ${code ?? signal}`))
    })
  })
}

async function runBrowser(provider: Provider, redisUrl: string, outputDir: string): Promise<void> {
  const { resolveEphemeralPostgresImage, startEphemeralEnvironment } = await import('../../packages/cli/src/lib/testing/integration')
  const environment = await startEphemeralEnvironment({
    logPrefix: `queue-qa-${provider}`,
    verbose: false,
    captureScreenshots: true,
    reuseExisting: false,
    loopbackHost: options.values.ipv6 ? '[::1]' : '127.0.0.1',
    environmentOverrides: {
      QUEUE_STRATEGY: provider === 'bullmq' ? 'async' : '',
      QUEUE_ROUTES: '',
      QUEUE_REDIS_URL: redisUrl,
      REDIS_URL: redisUrl,
      AUTO_SPAWN_WORKERS: 'false',
      NEXT_PUBLIC_AUTO_SPAWN_WORKERS: 'false',
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
      OM_ENABLE_ENTERPRISE_MODULES_SECURITY: 'false',
      OM_ENABLE_ENTERPRISE_MODULES_SSO: 'false',
      ENABLE_CRUD_API_CACHE: 'true',
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
    },
  })
  const snapshots = ['selected-todos.png', 'queued-operation.png', 'completed-operation.png']
  let screenshots: string[]
  try {
    const testEnvironment = {
      ...environment.commandEnvironment,
      OM_QUEUE_PROVIDER_QA: provider,
      OM_INTEGRATION_MODULES: 'example',
    }
    const playwright = requireFromRoot.resolve('@playwright/test/cli')
    await waitForSuccess(spawn(process.execPath, [
      playwright, 'test', browserSpec,
      '--config', '.ai/qa/tests/playwright.config.ts',
      '--grep', 'runs from the DataTable selection',
      '--output', outputDir,
      '--retries', '0',
      '--workers', '1',
      '--reporter', 'list',
    ], { cwd: root, env: testEnvironment, stdio: 'inherit' }), `${provider} browser suite`)
    const outputs = await readdir(outputDir, { recursive: true })
    screenshots = await Promise.all(snapshots.map(async (name) => {
      const match = outputs.find((entry) => path.basename(entry) === name)
      if (!match || (await stat(path.join(outputDir, match))).size === 0) {
        throw new Error(`[internal] Missing ${provider} screenshot: ${name}`)
      }
      return match
    }))
  } finally {
    await environment.stop()
  }

  await writeFile(path.join(outputDir, 'environment.json'), JSON.stringify({
    provider,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    workingTreeClean: execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() === '',
    node: process.version,
    postgresImage: resolveEphemeralPostgresImage(),
    ...(redisUrl ? { redisImage } : {}),
    screenshots,
    result: 'passed',
  }, null, 2) + '\n')
  console.log(`[queue-qa] ${provider} web producer and CLI worker passed. Screenshots: ${outputDir}`)
}

async function runPacked(providers: readonly Provider[], redisUrl: string): Promise<void> {
  const { withPackedStandaloneRegistry } = await import('../lib/packed-kernel-boot')
  const { runStandalonePresetInitialization } = await import('../lib/standalone-preset-initialization')
  await withPackedStandaloneRegistry(root, (registryUrl) => runStandalonePresetInitialization(root, {
    registryUrl,
    preset: 'empty',
    async afterInitialization(appDir, runtimeEnv) {
      const appScript = path.join(appDir, 'queue-packed-roundtrip.mjs')
      await copyFile(path.join(root, 'scripts/qa/queue-packed-roundtrip.mjs'), appScript)
      for (const provider of providers) {
        const isBullMQ = provider === 'bullmq'
        const queueEnv = {
          ...runtimeEnv,
          QUEUE_STRATEGY: isBullMQ ? 'async' : '',
          QUEUE_ROUTES: '',
          QUEUE_REDIS_URL: isBullMQ ? redisUrl : '',
          REDIS_URL: isBullMQ ? redisUrl : '',
          QUEUE_BASE_DIR: path.join(appDir, '.mercato', 'qa-queue'),
        }
        const name = `queue-qa-${randomUUID()}`
        const payload = randomUUID()
        for (const operation of ['produce', 'consume']) {
          await waitForSuccess(spawn(process.execPath, [appScript, operation, name, payload], {
            cwd: appDir, env: queueEnv, stdio: 'inherit',
          }), `${provider} packed ${operation}`)
        }
        console.log(`[queue-qa] ${provider} packed installation and cross-process delivery passed`)
      }
    },
  }))
}

async function runProvider(
  provider: Provider,
  artifactsRoot: string,
  redisUrl: string,
  redis?: StartedTestContainer,
): Promise<void> {
  if (!options.values['browser-only']) {
    const filenames = provider === 'local'
      ? ['factory.test.ts', 'local.strategy.test.ts', 'pending-probe.test.ts', 'runner.test.ts']
      : ['async.coalescing.redis.test.ts', 'publication.test.ts']
    const env = {
      ...process.env,
      QUEUE_TEST_REDIS_URL: redisUrl,
      OM_QUEUE_TEST_REDIS_URL: redisUrl,
      OM_QUEUE_TEST_REDIS_CONTAINER_ID: redis?.getId() ?? '',
    }
    await waitForSuccess(spawn('yarn', [
      'workspace', '@open-mercato/queue', 'test', '--runInBand', ...filenames,
    ], { cwd: root, env, stdio: 'inherit' }), `${provider} queue regressions`)
  }

  if (!options.values['unit-only']) {
    const outputDir = path.join(artifactsRoot, provider)
    await mkdir(outputDir, { recursive: true })
    await runBrowser(provider, redisUrl, outputDir)
  }
}

async function main(): Promise<void> {
  if (options.values.help) {
    console.log('yarn tsx scripts/qa/queue-providers.ts [--provider local|bullmq|all] [--artifacts DIR] [--unit-only|--browser-only|--packed-only] [--ipv6]')
    return
  }

  const selectedModes = [options.values['unit-only'], options.values['browser-only'], options.values['packed-only']]
  if (selectedModes.filter(Boolean).length > 1) {
    throw new Error('[internal] Select at most one of --unit-only, --browser-only and --packed-only')
  }

  const providers = selectProviders(options.values.provider)
  const artifacts = path.resolve(options.values.artifacts)
  process.chdir(root)

  const docker = await resolveDockerHostFromContext('queue-qa')
  if (docker) {
    process.env.DOCKER_HOST = docker.dockerHost
    process.env.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE = docker.socketOverride
  }

  const { GenericContainer, Wait } = requireFromCli('testcontainers') as typeof import('testcontainers')
  const redis = providers.includes('bullmq')
    ? await new GenericContainer(redisImage)
      .withExposedPorts(6379)
      .withHealthCheck({ test: ['CMD', 'redis-cli', 'ping'], interval: 1_000, timeout: 2_000, retries: 30 })
      .withWaitStrategy(Wait.forHealthCheck())
      .start()
    : undefined

  try {
    const redisAddress = redis ? new URL(`redis://localhost:${redis.getMappedPort(6379)}`) : undefined
    if (redisAddress && redis) redisAddress.hostname = redis.getHost()
    const redisUrl = redisAddress?.href ?? ''
    if (options.values['packed-only']) {
      await runPacked(providers, redisUrl)
      return
    }

    const failures: Error[] = []
    for (const provider of providers) {
      console.log(`[queue-qa] Running ${provider}`)
      try {
        const isBullMQ = provider === 'bullmq'
        await runProvider(provider, artifacts, isBullMQ ? redisUrl : '', isBullMQ ? redis : undefined)
      } catch (failure) {
        failures.push(failure instanceof Error ? failure : new Error(String(failure)))
      }
    }

    if (failures.length > 0) {
      throw new AggregateError(failures, '[internal] Queue provider QA failed')
    }
  } finally {
    await redis?.stop()
  }
}

void main().catch((failure: unknown) => {
  console.error(failure)
  process.exitCode = 1
})
