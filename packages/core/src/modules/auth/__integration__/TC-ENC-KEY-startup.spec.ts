import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'

const tenantProbe = 'dev-tenant-encryption-fallback-key-32chars'
const formsProbe = Buffer.from('ci-ephemeral-test-forms-master-1').toString('base64')
const runbook = 'https://docs.openmercato.com/user-guide/encryption#replace-a-published-key'

async function withWorker(
  overrides: NodeJS.ProcessEnv,
  verify: (worker: { exit: Promise<number | null>; output: () => string; stderr: () => string }) => Promise<void>,
  args = ['queue', 'worker', 'events'],
): Promise<void> {
  const appRoot = resolveAppRoot()
  const queueDir = await mkdtemp(path.join(tmpdir(), 'om-key-startup-'))
  const child = spawn(process.execPath, [path.join(appRoot, 'scripts', 'mercato-cli.mjs'), ...args], {
    cwd: appRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      OM_ALLOW_PUBLISHED_DEV_KEY: '',
      TENANT_DATA_ENCRYPTION: 'true',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: randomBytes(32).toString('hex'),
      TENANT_DATA_ENCRYPTION_KEY: '',
      FORMS_ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
      QUEUE_STRATEGY: 'local',
      QUEUE_BASE_DIR: queueDir,
      OM_LOG_LEVEL: 'info',
      OM_LOG_DESTINATION: 'stderr',
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += String(chunk) })
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
  try {
    await verify({ exit, output: () => stdout + stderr, stderr: () => stderr })
  } finally {
    child.kill('SIGKILL')
    try { await exit } finally {
      clearTimeout(timer)
      await rm(queueDir, { recursive: true, force: true })
    }
  }
}

test('TC-ENC-KEY-001 refuses a published tenant key before starting a worker', async () => {
  await withWorker({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe }, async worker => {
    expect(await worker.exit).toBe(1)
    expect(worker.stderr()).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
    expect(worker.stderr()).toContain(runbook)
    expect(worker.output()).not.toContain(tenantProbe)
    expect(worker.output()).not.toContain('Starting worker for queue')
  })
})

test('TC-ENC-KEY-001 production server ignores the development escape', async () => {
  await withWorker({
    NODE_ENV: 'development',
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe,
    OM_ALLOW_PUBLISHED_DEV_KEY: '1',
  }, async worker => {
    expect(await worker.exit).toBe(1)
    expect(worker.stderr()).toContain(runbook)
    expect(worker.output()).not.toContain(tenantProbe)
  }, ['server', 'start'])
})

test('TC-ENC-KEY-001 refuses a weak tenant key before starting a worker in production', async () => {
  await withWorker({
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'short-private-key-20',
    OM_ALLOW_PUBLISHED_DEV_KEY: '',
  }, async worker => {
    expect(await worker.exit).toBe(1)
    expect(worker.stderr()).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
    expect(worker.output()).not.toContain('short-private-key-20')
    expect(worker.output()).not.toContain('Starting worker for queue')
  })
})

for (const setup of [
  { title: 'development escape', key: tenantProbe, escape: '1', message: 'OM_ALLOW_PUBLISHED_DEV_KEY is set in production' },
]) {
  test(`TC-ENC-KEY-001 starts the isolated worker with one diagnostic for a ${setup.title}`, async () => {
    await withWorker({
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: setup.key,
      OM_ALLOW_PUBLISHED_DEV_KEY: setup.escape,
    }, async worker => {
      await expect.poll(worker.output, { timeout: 15_000 }).toContain('Starting worker for queue')
      expect(worker.stderr().split(setup.message)).toHaveLength(2)
      expect(worker.output()).not.toContain(setup.key)
    })
  })
}

test('TC-ENC-KEY-002 refuses a published Forms master key before starting a worker', async () => {
  await withWorker({ FORMS_ENCRYPTION_MASTER_KEY: formsProbe }, async worker => {
    expect(await worker.exit).toBe(1)
    expect(worker.stderr()).toContain('FORMS_ENCRYPTION_MASTER_KEY')
    expect(worker.stderr()).toContain(runbook)
    expect(worker.output()).not.toContain(formsProbe)
    expect(worker.output()).not.toContain('Starting worker for queue')
  })
})
