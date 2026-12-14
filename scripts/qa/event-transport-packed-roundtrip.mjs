import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GenericContainer, Wait } from 'testcontainers'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const rootManifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const postgres = '@open-mercato/event-transport-provider-postgres'
const nats = '@open-mercato/event-transport-provider-nats'
const partner = '@partner/custom-event-transport'

function packWorkspaces(workDir, roots, sources = {}) {
  const names = new Set(roots)
  for (const name of names) {
    if (sources[name]) continue
    const workspace = name.slice('@open-mercato/'.length)
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'packages', workspace, 'package.json'), 'utf8'))
    assert.equal(manifest.name, name)
    const tarball = path.join(workDir, workspace + '.tgz')
    execFileSync('yarn', ['workspace', name, 'pack', '--out', tarball], { cwd: repoRoot })
    sources[name] = 'file:' + tarball
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@open-mercato/')) names.add(dependency)
    }
  }
  return sources
}

function packPartner(workDir) {
  const partnerDir = path.join(workDir, 'partner-driver')
  mkdirSync(partnerDir)
  const { version, peerDependencies } = JSON.parse(readFileSync(path.join(repoRoot, 'packages/event-transport-provider-nats/package.json'), 'utf8'))
  writeFileSync(path.join(partnerDir, 'package.json'), JSON.stringify({
    name: partner,
    version: '1.2.3',
    type: 'module',
    exports: { '.': './index.mjs', './package.json': './package.json' },
    dependencies: { [nats]: version },
    peerDependencies,
    openMercato: { eventTransport: { contractVersion: 1, id: 'partner/custom', edition: 'oss' } },
  }))
  writeFileSync(path.join(partnerDir, 'index.mjs'), `
import { createNatsEventTransport } from '@open-mercato/event-transport-provider-nats'

export const eventTransport = {
  id: 'partner/custom',
  packageName: '@partner/custom-event-transport',
  contractVersion: 1,
  packageVersion: '1.2.3',
  edition: 'oss',
  createTransport({ settings, env }) {
    return { ...createNatsEventTransport(settings, env), id: 'partner/custom' }
  },
}
`)
  const filename = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', workDir], {
    cwd: partnerDir,
    encoding: 'utf8',
  }).trim()
  return 'file:' + path.join(workDir, filename)
}

function installConsumer(workDir, mode, sources) {
  const consumer = path.join(workDir, mode)
  mkdirSync(consumer)
  copyFileSync(path.join(repoRoot, 'yarn.lock'), path.join(consumer, 'yarn.lock'))
  writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({
    name: 'om-packed-' + mode,
    private: true,
    type: 'module',
    packageManager: rootManifest.packageManager,
    dependencies: {
      '@open-mercato/events': sources['@open-mercato/events'],
      '@open-mercato/shared': sources['@open-mercato/shared'],
      [postgres]: sources[postgres],
      ...(sources[partner] ? { [partner]: sources[partner] } : {}),
    },
    resolutions: { ...rootManifest.resolutions, ...sources },
  }))
  execFileSync('yarn', ['install', '--mode=skip-build'], {
    cwd: consumer,
    stdio: 'inherit',
    env: {
      ...process.env,
      YARN_NODE_LINKER: 'node-modules',
      YARN_ENABLE_IMMUTABLE_INSTALLS: '0',
      YARN_ENABLE_HARDENED_MODE: '0',
    },
  })
  writeFileSync(path.join(consumer, 'child-harness.mjs'), childHarness)
  return consumer
}

const childHarness = `
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createModuleEvents } from '@open-mercato/shared/modules/events'
import {
  publishCrossProcessEvent,
  registerCrossProcessEventListener,
  waitForBrowserEventTransportReady,
} from '@open-mercato/events/bridge'
import {
  closeEventTransports,
  defineEventTransportRegistration,
  getActiveBrowserEventTransport,
  getInitializedPostgresEventTransport,
  initializeEventTransports,
} from '@open-mercato/events/transport'
import { eventTransport as postgres } from '@open-mercato/event-transport-provider-postgres'

const require = createRequire(import.meta.url)
const namespace = process.env.OM_EVENT_TRANSPORT_NAMESPACE
const postgresReady = Promise.withResolvers()
const postgresMetadata = require('@open-mercato/event-transport-provider-postgres/package.json')
assert.equal(postgresMetadata.openMercato.eventTransport.id, 'open-mercato/postgres')
assert.equal(postgresMetadata.openMercato.eventTransport.contractVersion, 1)
const registrations = [defineEventTransportRegistration({
  packageMetadata: postgresMetadata,
  settings: () => ({ channel: 'MyEvents_' + namespace, namespace, connectionString: process.env.PACKED_DATABASE_URL }),
  load: async () => ({
    ...postgres,
    createTransport(context) {
      const runtime = postgres.createTransport(context)
      return {
        ...runtime,
        async subscribe(options) {
          const handle = await runtime.subscribe(options)
          postgresReady.resolve(handle.state)
          return handle
        },
      }
    },
  }),
})]

if (process.env.OM_BROWSER_EVENT_TRANSPORT) {
  const metadata = require('@open-mercato/event-transport-provider-nats/package.json')
  assert.equal(metadata.openMercato.eventTransport.id, 'open-mercato/nats')
  assert.equal(metadata.openMercato.eventTransport.contractVersion, 1)
  registrations.push(defineEventTransportRegistration({
    packageMetadata: require('@partner/custom-event-transport/package.json'),
    load: async () => (await import('@partner/custom-event-transport')).eventTransport,
    settings: () => ({ servers: [process.env.NATS_URL], namespace }),
  }))
} else {
  for (const name of ['@open-mercato/event-transport-provider-nats', '@nats-io/transport-node', '@partner/custom-event-transport']) {
    assert.throws(() => require.resolve(name), { code: 'MODULE_NOT_FOUND' })
  }
}

const eventIds = ['packed_smoke.message.sent', 'packed_smoke.room.closed']
createModuleEvents({
  moduleId: 'packed_smoke',
  events: [
    { id: eventIds[0], label: 'Ping', clientBroadcast: true },
    { id: eventIds[1], label: 'Private', crossProcessBroadcast: true },
  ],
})

await initializeEventTransports(registrations)
const received = []
let unsubscribe
try {
  if (process.argv[2] === 'web') {
    const finished = once(process, 'message')
    unsubscribe = registerCrossProcessEventListener(({ event, payload }) => {
      received.push(event + ':' + payload.id)
    }, { lane: 'all' })
    assert.equal(await postgresReady.promise, 'ready')
    assert.equal(await waitForBrowserEventTransportReady({ timeoutMs: 5000 }), true)
    process.send('ready')
    await finished
    const deadline = Date.now() + 5000
    while (received.length < eventIds.length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const compareEvents = (left, right) => left.localeCompare(right)
    assert.deepEqual(received.sort(compareEvents), eventIds.map(event => event + ':' + namespace).sort(compareEvents))
  } else {
    for (const event of eventIds) {
      await publishCrossProcessEvent(event, { id: namespace, tenantId: 't1' }, { tenantId: 't1' })
    }
  }
} finally {
  unsubscribe?.()
  const runtimes = [getInitializedPostgresEventTransport(), getActiveBrowserEventTransport()].filter(Boolean)
  await closeEventTransports()
  assert.equal(runtimes.length, process.env.OM_BROWSER_EVENT_TRANSPORT ? 2 : 1)
  for (const runtime of runtimes) {
    assert.equal((await runtime.healthcheck()).reasonCode, 'closed')
  }
}
`

async function runCrossProcessCheck(consumer, databaseUrl, natsUrl) {
  const harness = path.join(consumer, 'child-harness.mjs')
  const readers = []
  try {
    for (const namespace of ['alpha', 'beta']) {
      const env = {
        PACKED_DATABASE_URL: databaseUrl,
        OM_BROWSER_EVENT_TRANSPORT: natsUrl ? 'partner/custom' : '',
        OM_EVENT_TRANSPORT_NAMESPACE: namespace,
        ...(natsUrl ? { NATS_URL: natsUrl } : {}),
      }
      const child = fork(harness, ['web'], { cwd: consumer, env, execArgv: [], timeout: 30_000 })
      const exited = once(child, 'exit')
      readers.push({ child, exited, env })
      const [message] = await Promise.race([once(child, 'message'), exited])
      assert.equal(message, 'ready', 'Packed web reader exited before subscription readiness')
    }
    for (const { env } of readers) {
      execFileSync(process.execPath, [harness, 'worker'], { cwd: consumer, env, stdio: 'inherit', timeout: 10_000 })
    }
    for (const { child } of readers) child.send('finish')
    for (const { exited } of readers) assert.deepEqual(await exited, [0, null], 'Packed reader failed to shut down cleanly')
  } finally {
    for (const { child } of readers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    await Promise.allSettled(readers.map(({ exited }) => exited))
  }
}

async function main() {
  const workDir = mkdtempSync(path.join(tmpdir(), 'om-event-transport-packed-'))
  const containers = []
  try {
    const template = readFileSync(path.join(repoRoot, 'packages/create-app/template/package.json.template'), 'utf8')
    assert.ok(template.includes(postgres))
    assert.ok(!template.includes(nats))
    const events = JSON.parse(readFileSync(path.join(repoRoot, 'packages/events/package.json'), 'utf8'))
    assert.ok(events.dependencies[postgres])
    assert.equal(events.dependencies[nats], undefined)

    const sources = packWorkspaces(workDir, ['@open-mercato/events'])
    assert.ok(sources[postgres])
    assert.ok(!sources[nats])
    const defaultConsumer = installConsumer(workDir, 'postgres-default', sources)
    const pgContainer = await new GenericContainer('postgres:17-alpine')
      .withExposedPorts(5432)
      .withEnvironment({
        POSTGRES_USER: 'om_pack',
        POSTGRES_PASSWORD: 'om_pack_password',
        POSTGRES_DB: 'om_pack_db',
      })
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    containers.push(pgContainer)
    const databaseUrl = `postgres://om_pack:om_pack_password@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/om_pack_db`
    await runCrossProcessCheck(defaultConsumer, databaseUrl)

    const partnerSources = packWorkspaces(workDir, [nats], { ...sources, [partner]: packPartner(workDir) })
    const partnerConsumer = installConsumer(workDir, 'partner-nats', partnerSources)
    const natsContainer = await new GenericContainer('nats:2.10-alpine')
      .withExposedPorts(4222)
      .withWaitStrategy(Wait.forLogMessage('Server is ready'))
      .start()
    containers.push(natsContainer)
    const natsUrl = `nats://${natsContainer.getHost()}:${natsContainer.getMappedPort(4222)}`
    await runCrossProcessCheck(partnerConsumer, databaseUrl, natsUrl)

    console.log(JSON.stringify({
      packedQualification: 'passed',
      defaultPostgresTarballVerified: true,
      natsOptionalInDefaultTemplate: true,
      natsTarballVerified: true,
      crossProcessPostgresDefault: 'passed',
      crossProcessPartnerDriverOverNats: 'passed',
      namespaceIsolation: 'passed',
      shutdown: 'passed',
    }, null, 2))
  } finally {
    await Promise.allSettled(containers.map(container => container.stop()))
    rmSync(workDir, { recursive: true, force: true })
  }
}

await main()
