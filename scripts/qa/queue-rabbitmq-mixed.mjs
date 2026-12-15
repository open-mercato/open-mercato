import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createResolver } from '@open-mercato/cli/lib/resolver'
import { assertQueueCutoverReady } from '@open-mercato/queue/driver-runtime'

const root = path.resolve(import.meta.dirname, '../..')
const cli = path.join(root, 'packages/cli/dist/bin.js')
const requireFromCli = createRequire(path.join(root, 'packages/cli/package.json'))
const { GenericContainer, Wait, getContainerRuntimeClient } = requireFromCli('testcontainers')
const rabbitImage = 'rabbitmq:4.3.8-management'
const postgresImage = 'pgvector/pgvector:pg16'
const rabbitPackage = '@open-mercato/enterprise-queue-rabbitmq'
const localPackage = '@open-mercato/queue-provider-local'
const executionQueue = 'example-todos-bulk-complete'
const recoveryQueue = 'example-todos-bulk-dispatch'
const runLabel = 'open-mercato.queue-rabbitmq-smoke'
const runId = randomUUID()
const password = randomUUID()
const interrupted = new AbortController()
const children = new Set()
const containers = []
let runtime

await access(cli)
const app = await realpath(await mkdtemp(path.join(tmpdir(), 'om-rabbit-mixed-cli-')))
const receiptsFile = path.join(app, 'receipts.jsonl')
const baseEnv = {
  PATH: process.env.PATH,
  NODE_ENV: 'development',
  OM_ENABLE_ENTERPRISE_MODULES: 'true',
  TENANT_DATA_ENCRYPTION: 'no',
  DOTENV_CONFIG_QUIET: 'true',
}

const fixture = {
  'package.json': JSON.stringify({ name: 'queue-mixed-qa', private: true, type: 'module' }),
  '.env': '',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler',
      resolveJsonModule: true, experimentalDecorators: true, emitDecoratorMetadata: true,
      baseUrl: '.', paths: { '@/*': ['./src/*'] },
    },
  }),
  'src/modules.ts': "export const enabledModules = [{ id: 'queue_qa', from: '@app' }]\n",
  'src/providers/queue.ts': `
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import localMetadata from '${localPackage}/package.json' with { type: 'json' }
import rabbitMetadata from '${rabbitPackage}/package.json' with { type: 'json' }
export const queueProviders = [
  defineQueueProviderRegistration({
    strategy: 'local',
    packageMetadata: localMetadata,
    load: () => import('${localPackage}').then(({ queueDriver }) => queueDriver),
  }),
  defineQueueProviderRegistration({
    packageMetadata: rabbitMetadata,
    load: () => import('${rabbitPackage}').then(({ queueDriver }) => queueDriver),
  }),
]
`,
  'src/modules/queue_qa/index.ts': "export const metadata = { title: 'Mixed queue QA fixture', version: '0.0.1' }\n",
  'src/modules/queue_qa/data/entities.ts': `
import { Entity, PrimaryKey } from '@mikro-orm/decorators/legacy'
@Entity({ tableName: 'qa_unused_fixture' })
export class QaUnusedFixture {
  @PrimaryKey({ type: 'string' })
  id!: string
}
`,
  'produce.mjs': `
import assert from 'node:assert/strict'
import { bootstrapQueueProviders } from '@open-mercato/cli/lib/queue-provider-manifest'
import { createModuleQueue, createRoutedQueueProducer } from '@open-mercato/queue'
import { closeQueueProviders, describeQueueRouting } from '@open-mercato/queue/driver-runtime'
await bootstrapQueueProviders(process.cwd())
console.log('ROUTING ' + JSON.stringify(await describeQueueRouting()))
const recovery = createModuleQueue('${recoveryQueue}')
try {
  const externalId = await createRoutedQueueProducer('${executionQueue}').enqueue(
    { tenantId: 'qa-one' }, { jobId: 'direct-rabbit' },
  )
  assert.equal(externalId, 'direct-rabbit')
  const recoveryId = await recovery.enqueue({ tenantId: 'qa-two' }, { jobId: 'local-recovery' })
  assert.equal(recoveryId, 'local-recovery')
} finally {
  await recovery.close()
  await closeQueueProviders()
}
`,
}
for (const queue of [executionQueue, recoveryQueue]) {
  const recover = queue === recoveryQueue ? `
  await createRoutedQueueProducer('${executionQueue}').enqueue(job.payload, { jobId: 'recovered-rabbit' })
` : ''
  fixture[`src/modules/queue_qa/workers/${queue}.worker.ts`] = `
import { appendFile } from 'node:fs/promises'
import { createRoutedQueueProducer } from '@open-mercato/queue'
import { describeQueueRouting } from '@open-mercato/queue/driver-runtime'
export const metadata = { queue: '${queue}', concurrency: 1 }
export default async function handle(
  job: { id: string, payload: { tenantId: string } },
  ctx: { queueName: string, resolve: (key: string) => unknown },
) {
  if (!ctx.resolve('em')) throw new Error('[internal] Missing per-job entity manager')
  const { fingerprint } = await describeQueueRouting()
  const receipt = { id: job.id, queue: ctx.queueName, tenant: job.payload.tenantId, fingerprint }
  await appendFile(process.env.QA_MIXED_RECEIPTS!, JSON.stringify(receipt) + '\\n')
${recover}}
`
}

async function writeFixture() {
  for (const [relative, contents] of Object.entries(fixture)) {
    const file = path.join(app, relative)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, contents)
  }
  const installed = path.join(root, 'node_modules')
  const deps = path.join(app, 'node_modules')
  await mkdir(path.join(deps, '@open-mercato/core'), { recursive: true })
  for (const name of await readdir(installed)) {
    if (name.startsWith('.') || name === '@open-mercato') continue
    await symlink(path.join(installed, name), path.join(deps, name))
  }
  const workspace = path.join(installed, '@open-mercato')
  for (const name of await readdir(workspace)) {
    if (name === 'core') continue
    await symlink(path.join(workspace, name), path.join(deps, '@open-mercato', name))
  }
  // A real core package directory makes the generator treat the fixture as standalone.
  const core = path.join(deps, '@open-mercato/core')
  await copyFile(path.join(workspace, 'core/package.json'), path.join(core, 'package.json'))
  await symlink(path.join(workspace, 'core/dist'), path.join(core, 'dist'))
  const resolver = createResolver(app)
  assert.equal(resolver.isMonorepo(), false)
  assert.equal(resolver.getAppDir(), app)
  assert.equal(resolver.getOutputDir(), path.join(app, '.mercato/generated'))
}

function redact(output) {
  return output.replaceAll(password, '[password]').replaceAll(app, '[fixture]').replaceAll(root, '[repo]')
}

function start(args, env) {
  interrupted.signal.throwIfAborted()
  const child = spawn(process.execPath, args, { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { output = (output + chunk).slice(-32_000) })
  }
  let finished = false
  const exit = new Promise((resolve) => {
    child.once('error', (error) => { output += error.message })
    child.once('close', (code, signal) => {
      finished = true
      children.delete(child)
      resolve({ code, signal, output: redact(output) })
    })
  })
  return { child, exit, finished: () => finished, output: () => redact(output) }
}

async function run(args, env, expectedCode = 0) {
  const command = start(args, env)
  const timer = setTimeout(() => command.child.kill('SIGKILL'), 45_000)
  try {
    const { code, signal, output } = await command.exit
    assert.equal(code, expectedCode, `Child exit ${code ?? signal}\n${output}`)
    return output
  } finally {
    clearTimeout(timer)
  }
}

async function until(check, description, worker) {
  const deadline = AbortSignal.timeout(45_000)
  while (!deadline.aborted) {
    interrupted.signal.throwIfAborted()
    if (worker.finished()) throw new Error(`Worker exited before ${description}\n${worker.output()}`)
    const value = await check()
    if (value) return value
    await wait(100)
  }
  throw new Error(`Timed out waiting for ${description}\n${worker.output()}`)
}

function parseRouting(output) {
  const json = /(^|\n)\{\n  "selection"[\s\S]*?\n\}/.exec(output)?.[0]
  assert(json, `CLI routing JSON was absent\n${output}`)
  return JSON.parse(json)
}

function assertRabbitStatus(output, consumers) {
  assert.match(output, new RegExp(`^  consumers: ${consumers}$`, 'm'))
  assert.match(output, /^  ready: 0$/m)
  assert.match(output, /^  deadLetterReady: 0$/m)
}

async function cleanup() {
  const errors = []
  const tasks = [
    async () => {
      for (const child of children) child.kill('SIGTERM')
      const deadline = AbortSignal.timeout(5_000)
      while (children.size > 0 && !deadline.aborted) await wait(50)
      for (const child of children) child.kill('SIGKILL')
      const killDeadline = AbortSignal.timeout(5_000)
      while (children.size > 0 && !killDeadline.aborted) await wait(50)
      assert.equal(children.size, 0, 'A QA child process did not stop')
    },
    async () => {
      if (!runtime) return
      await Promise.allSettled(containers.map((container) => container.stop({ remove: true, removeVolumes: true })))
      const { dockerode } = runtime.container
      const remaining = await dockerode.listContainers({ all: true, filters: { label: [`${runLabel}=${runId}`] } })
      await Promise.all(remaining.map(({ Id }) => dockerode.getContainer(Id).remove({ force: true, v: true })))
    },
  ]
  for (const task of tasks) {
    try { await task() } catch (error) { errors.push(error) }
  }
  try { await rm(app, { recursive: true, force: true }) } catch (error) { errors.push(error) }
  if (errors.length) throw new AggregateError(errors, 'Failed to remove QA resources')
}

function onSignal() {
  interrupted.abort(new Error('Queue smoke interrupted'))
  for (const child of children) child.kill('SIGTERM')
}

process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)
let evidence
try {
  await writeFixture()
  await run([cli, 'generate', 'all', '--quiet'], baseEnv)

  runtime = await getContainerRuntimeClient()
  assert(['localhost', '127.0.0.1', '::1'].includes(runtime.info.containerRuntime.host), 'Use a local Docker context')
  const labels = { [runLabel]: runId }
  const rabbit = await new GenericContainer(rabbitImage)
    .withLabels(labels)
    .withEnvironment({ RABBITMQ_DEFAULT_USER: 'qa-cli', RABBITMQ_DEFAULT_PASS: password })
    .withExposedPorts(5672)
    .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
    .withStartupTimeout(60_000)
    .start()
  containers.push(rabbit)
  interrupted.signal.throwIfAborted()

  const postgres = await new GenericContainer(postgresImage)
    .withLabels(labels)
    .withEnvironment({ POSTGRES_USER: 'qa_cli', POSTGRES_PASSWORD: password, POSTGRES_DB: 'qa_cli' })
    .withExposedPorts(5432)
    .withHealthCheck({ test: ['CMD-SHELL', 'pg_isready -U qa_cli -d qa_cli'], interval: 1000, timeout: 1000, retries: 30 })
    .withWaitStrategy(Wait.forHealthCheck())
    .withStartupTimeout(60_000)
    .start()
  containers.push(postgres)

  const broker = `amqp://127.0.0.1:${rabbit.getMappedPort(5672)}/%2F`
  const brokerCredentials = new URL(broker)
  brokerCredentials.username = 'qa-cli'
  brokerCredentials.password = password
  const env = {
    ...baseEnv,
    DATABASE_SSL: 'false',
    DATABASE_URL: `postgres://qa_cli:${password}@127.0.0.1:${postgres.getMappedPort(5432)}/qa_cli`,
    QA_MIXED_AMQP_URL: brokerCredentials.href,
    QA_MIXED_RECEIPTS: receiptsFile,
    QUEUE_BASE_DIR: path.join(app, 'queues'),
    QUEUE_STRATEGY: `npm:${rabbitPackage}`,
    QUEUE_ROUTES: JSON.stringify({
      baseline: 'local',
      queues: { [executionQueue]: { broker, source: 'qa-work', deadLetter: 'qa-dead', urlEnv: 'QA_MIXED_AMQP_URL', deliveryLimit: 2 } },
    }),
  }
  const routingCommand = [cli, 'queue', 'routing']
  const routingOutput = await run(routingCommand, env)
  assert(routingOutput.includes(`Verify producers for external queues (${executionQueue}) before cutover.`))
  const routing = parseRouting(routingOutput)
  const routeFor = (report, queue) => report.routes.find(({ queueName }) => queueName === queue)
  assert.equal(routeFor(routing, executionQueue)?.transport, rabbitPackage)
  assert.equal(routeFor(routing, recoveryQueue)?.transport, localPackage)

  const worker = start([cli, 'queue', 'worker', '--all'], env)
  await until(() => worker.output().includes('[worker] All workers started.'), 'CLI worker readiness', worker)
  const producerOutput = await run([path.join(app, 'produce.mjs')], env)
  const producerRoutingLine = producerOutput.split('\n').find((line) => line.startsWith('ROUTING '))
  assert(producerRoutingLine, 'Producer routing was absent')
  const producerRouting = JSON.parse(producerRoutingLine.slice('ROUTING '.length))
  assert.deepEqual(producerRouting, routing)
  const workerReceipts = await until(async () => {
    let contents
    try { contents = await readFile(receiptsFile, 'utf8') } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return null
    }
    const completeLines = contents.split('\n').slice(0, -1)
    return completeLines.length >= 3 ? completeLines.map((line) => JSON.parse(line)) : null
  }, 'three job receipts', worker)
  const workerFingerprint = workerReceipts[0].fingerprint
  assert(workerReceipts.every(({ fingerprint }) => fingerprint === workerFingerprint))
  const receipts = workerReceipts.map(({ id, queue, tenant }) => ({ id, queue, tenant }))
  assert.deepEqual(receipts.sort((left, right) => left.id.localeCompare(right.id)), [
    { id: 'direct-rabbit', queue: executionQueue, tenant: 'qa-one' },
    { id: 'local-recovery', queue: recoveryQueue, tenant: 'qa-two' },
    { id: 'recovered-rabbit', queue: executionQueue, tenant: 'qa-two' },
  ])

  const expectedProcesses = [{ id: 'producer', role: 'producer' }, { id: 'cli-worker', role: 'worker' }]
  const cutover = {
    fingerprint: routing.fingerprint,
    expectedProcesses,
    reports: [
      { ...expectedProcesses[0], fingerprint: producerRouting.fingerprint },
      { ...expectedProcesses[1], fingerprint: workerFingerprint, ready: true },
    ],
  }
  assertQueueCutoverReady(cutover)

  const status = (queue) => run([cli, 'queue', 'status', queue], env)
  const [rabbitStatus, localStatus] = await Promise.all([status(executionQueue), status(recoveryQueue)])
  assertRabbitStatus(rabbitStatus, 1)
  assert.match(localStatus, /^  Waiting:\s+0$/m)
  assert.match(localStatus, /^  Active:\s+0$/m)
  assert.match(localStatus, /^  Completed:\s+1$/m)
  assert.match(localStatus, /^  Failed:\s+0$/m)
  assert.match(await run([cli, 'queue', 'clear', executionQueue], env, 1), /does not support this operation/)

  const driftedRouting = parseRouting(await run(routingCommand, { ...env, QUEUE_BASE_DIR: path.join(app, 'other-queues') }))
  assert.notEqual(driftedRouting.fingerprint, routing.fingerprint)
  assert.deepEqual(routeFor(driftedRouting, executionQueue), routeFor(routing, executionQueue))
  assert.throws(() => assertQueueCutoverReady({
    ...cutover,
    reports: [cutover.reports[0], { ...cutover.reports[1], fingerprint: driftedRouting.fingerprint }],
  }), { code: 'not_ready' })

  worker.child.kill('SIGTERM')
  const ending = await Promise.race([worker.exit, wait(15_000, null, { ref: false })])
  assert(ending, 'Worker did not stop after SIGTERM')
  assert.equal(ending.code, 0, ending.output)
  assertRabbitStatus(await status(executionQueue), 0)
  evidence = {
    node: process.version, images: [rabbitImage, postgresImage], routingFingerprint: routing.fingerprint, receipts,
    rabbit: { ready: 0, deadLetterReady: 0, consumersBeforeShutdown: 1, consumersAfterShutdown: 0 },
    local: { waiting: 0, active: 0, completed: 1, failed: 0 },
    externalClearRefused: true, changedLocalDirectoryBlockedCutover: true, workerExitCode: ending.code,
  }
} catch (error) {
  console.error(redact(error.stack ?? String(error)))
  process.exitCode = 1
} finally {
  try { await cleanup() } catch (error) {
    console.error(redact(String(error)))
    process.exitCode = 1
  }
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
}
if (evidence && process.exitCode !== 1) console.log(JSON.stringify(evidence, null, 2))
