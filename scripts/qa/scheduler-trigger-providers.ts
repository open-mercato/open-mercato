import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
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
const browserSpec = 'packages/scheduler/src/modules/scheduler/__integration__/TC-SCHED-TRIGGER-STATUS.spec.ts'

type Provider = 'default' | 'local' | 'bullmq' | 'postgres'

const options = parseArgs({
  options: {
    provider: { type: 'string', default: 'all' },
    artifacts: { type: 'string', default: '.ai/qa/test-results/scheduler-trigger-providers' },
    'unit-only': { type: 'boolean', default: false },
    'browser-only': { type: 'boolean', default: false },
    ipv6: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
})

function selectProviders(value: string): Provider[] {
  if (value === 'default' || value === 'local' || value === 'bullmq' || value === 'postgres') return [value]
  if (value === 'all') return ['default', 'local', 'bullmq', 'postgres']
  throw new Error('[internal] --provider must be default, local, bullmq, postgres, or all')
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

async function ensureDockerHost(): Promise<void> {
  const docker = await resolveDockerHostFromContext('scheduler-qa')
  if (docker) {
    process.env.DOCKER_HOST = docker.dockerHost
    process.env.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE = docker.socketOverride
  }
}

async function startDisposablePostgres(): Promise<{ url: string; container: StartedTestContainer; image: string }> {
  await ensureDockerHost()
  const { resolveEphemeralPostgresImage } = await import('../../packages/cli/src/lib/testing/integration')
  const { GenericContainer, Wait } = requireFromCli('testcontainers') as typeof import('testcontainers')
  const image = resolveEphemeralPostgresImage()
  const container = await new GenericContainer(image)
    .withEnvironment({
      POSTGRES_USER: 'postgres',
      POSTGRES_PASSWORD: 'postgres',
      POSTGRES_DB: 'mercato_scheduler_qa',
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start()
  const host = container.getHost()
  const port = container.getMappedPort(5432)
  return {
    url: `postgres://postgres:postgres@${host}:${port}/mercato_scheduler_qa`,
    container,
    image,
  }
}

async function startDisposableRedis(): Promise<{ url: string; container: StartedTestContainer }> {
  await ensureDockerHost()
  const { GenericContainer, Wait } = requireFromCli('testcontainers') as typeof import('testcontainers')
  const container = await new GenericContainer(redisImage)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
    .start()
  const host = container.getHost()
  const port = container.getMappedPort(6379)
  return {
    url: `redis://${host}:${port}`,
    container,
  }
}

async function runUnitQualification(provider: Provider): Promise<void> {
  const baseEnv = { ...process.env, TMPDIR: '/tmp' }

  if (provider === 'default') {
    await waitForSuccess(
      spawn('yarn', [
        'workspace', '@open-mercato/scheduler', 'test',
        'src/trigger-provider/__tests__/runtime.test.ts',
        'src/modules/scheduler/api/trigger-status/__tests__/route.test.ts',
        'src/modules/scheduler/components/__tests__/TriggerStatusPanel.test.tsx',
        'src/modules/scheduler/backend/config/scheduled-jobs/__tests__/page.permissions.test.tsx',
        'src/modules/scheduler/__tests__/cli.run.test.ts',
        'src/modules/scheduler/__tests__/cli.database.test.ts',
      ], { cwd: root, env: baseEnv, stdio: 'inherit' }),
      'default scheduler trigger unit tests',
    )
    return
  }

  if (provider === 'local') {
    await waitForSuccess(
      spawn('yarn', ['workspace', '@open-mercato/scheduler-provider-local', 'test'], {
        cwd: root,
        env: baseEnv,
        stdio: 'inherit',
      }),
      'local trigger provider tests',
    )
    return
  }

  if (provider === 'bullmq') {
    const redis = await startDisposableRedis()
    try {
      await waitForSuccess(
        spawn('yarn', ['workspace', '@open-mercato/scheduler-provider-bullmq', 'test'], {
          cwd: root,
          env: { ...baseEnv, QUEUE_TEST_REDIS_URL: redis.url },
          stdio: 'inherit',
        }),
        'bullmq trigger provider tests',
      )
    } finally {
      await redis.container.stop()
    }
    return
  }

  // PostgreSQL active-clock qualification: unit + real PostgreSQL two-controller concurrency/crash/replay suite
  await waitForSuccess(
    spawn('yarn', ['workspace', '@open-mercato/scheduler-provider-postgres', 'test'], {
      cwd: root,
      env: baseEnv,
      stdio: 'inherit',
    }),
    'postgres trigger provider contract tests',
  )

  const pg = await startDisposablePostgres()
  try {
    await waitForSuccess(
      spawn('yarn', [
        'workspace', '@open-mercato/scheduler', 'test',
        'src/modules/scheduler/lib/__tests__/postgresTriggerStore.pg.test.ts',
        'src/modules/scheduler/lib/__tests__/databaseContext.test.ts',
        'src/modules/scheduler/migrations/__tests__/Migration20261211120000.pg.test.ts',
        'src/modules/scheduler/workers/__tests__/execute-schedule.occurrence-fencing.test.ts',
      ], {
        cwd: root,
        env: { ...baseEnv, OM_SCHEDULER_PG_URL: pg.url },
        stdio: 'inherit',
      }),
      'postgres two-controller qualification tests',
    )
  } finally {
    await pg.container.stop()
  }
}

async function runBrowserQa(provider: Provider, redisUrl: string, outputDir: string): Promise<void> {
  const { resolveEphemeralPostgresImage, startEphemeralEnvironment } = await import('../../packages/cli/src/lib/testing/integration')
  await mkdir(outputDir, { recursive: true })
  const screenshotDir = path.join(outputDir, 'screenshots')
  await mkdir(screenshotDir, { recursive: true })

  const envOverrides: Record<string, string> = {
    QUEUE_STRATEGY: provider === 'default' || provider === 'local' ? 'local' : 'async',
    OM_SCHEDULER_TRIGGER_PROVIDER: provider === 'default'
      ? ''
      : provider === 'local'
        ? 'open-mercato/local'
        : provider === 'bullmq'
          ? 'open-mercato/bullmq'
          : 'open-mercato/postgres',
    QUEUE_REDIS_URL: redisUrl,
    REDIS_URL: redisUrl,
    AUTO_SPAWN_WORKERS: 'false',
    NEXT_PUBLIC_AUTO_SPAWN_WORKERS: 'false',
    AUTO_SPAWN_SCHEDULER: provider === 'postgres' ? 'true' : 'false',
    OM_ENABLE_ENTERPRISE_MODULES: 'false',
    OM_ENABLE_ENTERPRISE_MODULES_SECURITY: 'false',
    OM_ENABLE_ENTERPRISE_MODULES_SSO: 'false',
  }

  const environment = await startEphemeralEnvironment({
    logPrefix: `scheduler-qa-${provider}`,
    verbose: false,
    captureScreenshots: true,
    reuseExisting: false,
    loopbackHost: options.values.ipv6 ? '[::1]' : '127.0.0.1',
    environmentOverrides: envOverrides,
  })

  const expectedScreenshots = [
    'superadmin-healthy-status.png',
    'superadmin-degraded-status.png',
    'superadmin-unknown-fallback.png',
    'superadmin-mobile-status.png',
    'non-superadmin-panel-hidden.png',
  ]

  let screenshots: string[] = []
  try {
    const testEnv = {
      ...environment.commandEnvironment,
      TMPDIR: '/tmp',
      OM_INTEGRATION_MODULES: 'scheduler',
      OM_SCHEDULER_QA_SCREENSHOT_DIR: screenshotDir,
    }
    const playwright = requireFromRoot.resolve('@playwright/test/cli')
    await waitForSuccess(
      spawn(process.execPath, [
        playwright, 'test', browserSpec,
        '--config', '.ai/qa/tests/playwright.config.ts',
        '--output', path.join(outputDir, 'playwright-output'),
        '--retries', '0',
        '--workers', '1',
        '--reporter', 'list',
      ], { cwd: root, env: testEnv, stdio: 'inherit' }),
      `${provider} scheduler trigger browser QA`,
    )

    const files = await readdir(screenshotDir)
    screenshots = await Promise.all(expectedScreenshots.map(async (name) => {
      if (!files.includes(name) || (await stat(path.join(screenshotDir, name))).size === 0) {
        throw new Error(`[internal] Missing or empty ${provider} screenshot: ${name}`)
      }
      return path.join('screenshots', name)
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

  console.log(`[scheduler-qa] ${provider} browser QA passed. Screenshots: ${screenshotDir}`)
}

async function main(): Promise<void> {
  if (options.values.help) {
    console.log([
      'Usage: yarn tsx scripts/qa/scheduler-trigger-providers.ts [options]',
      '',
      'Options:',
      '  --provider default|local|bullmq|postgres|all   Profile(s) to verify (default: all)',
      '  --unit-only                              Run unit & real-Postgres two-controller tests only',
      '  --browser-only                           Run ephemeral browser QA & screenshots only',
      '  --artifacts <dir>                        Artifact output directory',
      '  --ipv6                                   Bind ephemeral app on [::1]',
    ].join('\n'))
    return
  }

  const providers = selectProviders(options.values.provider)
  const artifactsRoot = path.resolve(root, options.values.artifacts)
  await mkdir(artifactsRoot, { recursive: true })

  let redis: { url: string; container: StartedTestContainer } | null = null
  const needsRedis = !options.values['unit-only'] && providers.some((p) => p !== 'default' && p !== 'local')

  try {
    if (needsRedis) {
      redis = await startDisposableRedis()
    }

    for (const provider of providers) {
      console.log(`\n=== [scheduler-qa] Running profile: ${provider} ===`)
      if (!options.values['browser-only']) {
        await runUnitQualification(provider)
      }
      if (!options.values['unit-only']) {
        await runBrowserQa(provider, redis?.url ?? '', path.join(artifactsRoot, provider))
      }
    }
  } finally {
    if (redis) {
      await redis.container.stop()
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
