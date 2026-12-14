import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GenericContainer, Wait } from 'testcontainers'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function packWorkspace(workspaceDir, outDir) {
  const pkgJsonPath = path.join(workspaceDir, 'package.json')
  const originalRaw = readFileSync(pkgJsonPath, 'utf8')
  const pkg = JSON.parse(originalRaw)
  const version = pkg.version

  // Temporarily replace workspace:* ranges with exact local version for clean npm pack metadata
  const rewriteDeps = (deps) => {
    if (!deps) return deps
    const next = {}
    for (const [key, val] of Object.entries(deps)) {
      next[key] = typeof val === 'string' && val.startsWith('workspace:') ? version : val
    }
    return next
  }

  const rewritten = {
    ...pkg,
    dependencies: rewriteDeps(pkg.dependencies),
    peerDependencies: rewriteDeps(pkg.peerDependencies),
  }

  writeFileSync(pkgJsonPath, `${JSON.stringify(rewritten, null, 2)}\n`)
  try {
    const filename = execFileSync('npm', ['pack', '--pack-destination', outDir, '--silent'], {
      cwd: workspaceDir,
      encoding: 'utf8',
    }).trim().split('\n').pop()
    return path.join(outDir, filename)
  } finally {
    writeFileSync(pkgJsonPath, originalRaw)
  }
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

async function main() {
  const workDir = mkdtempSync(path.join(tmpdir(), 'om-event-transport-packed-'))
  const tarballsDir = path.join(workDir, 'tarballs')
  mkdirSync(tarballsDir, { recursive: true })

  const pgContainerPromise = new GenericContainer('postgres:17-alpine')
    .withExposedPorts(5432)
    .withEnvironment({
      POSTGRES_USER: 'om_pack',
      POSTGRES_PASSWORD: 'om_pack_password',
      POSTGRES_DB: 'om_pack_db',
    })
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start()

  const natsPort = await allocateFreePort()
  const natsContainerPromise = new GenericContainer('nats:2.10-alpine')
    .withExposedPorts({ container: 4222, host: natsPort })
    .withWaitStrategy(Wait.forLogMessage('Server is ready'))
    .start()

  const [pgContainer, natsContainer] = await Promise.all([pgContainerPromise, natsContainerPromise])

  try {
    const databaseUrl = `postgres://om_pack:om_pack_password@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/om_pack_db`
    const natsServerUrl = `nats://127.0.0.1:${natsPort}`

    // Pack the event transport packages (without touching NATS in Case A)
    const pgTgz = packWorkspace(path.join(repoRoot, 'packages/event-transport-provider-postgres'), tarballsDir)
    const natsTgz = packWorkspace(path.join(repoRoot, 'packages/event-transport-provider-nats'), tarballsDir)

    // -------------------------------------------------------------------------
    // Case A: Default standalone consumer — PostgreSQL ONLY, NATS NOT installed!
    // -------------------------------------------------------------------------
    const consumerDefaultDir = path.join(workDir, 'consumer-default')
    mkdirSync(consumerDefaultDir, { recursive: true })
    writeFileSync(
      path.join(consumerDefaultDir, 'package.json'),
      JSON.stringify({
        name: 'om-packed-default-consumer',
        private: true,
        type: 'module',
      }, null, 2),
    )

    // Verify packed tarball contents for PostgreSQL provider
    execFileSync('tar', ['-xzf', pgTgz, '-C', consumerDefaultDir])
    const extractedPgPkg = JSON.parse(readFileSync(path.join(consumerDefaultDir, 'package/package.json'), 'utf8'))
    assert.equal(extractedPgPkg.name, '@open-mercato/event-transport-provider-postgres')
    assert.equal(extractedPgPkg.openMercato.eventTransport.id, 'open-mercato/postgres')
    assert.equal(extractedPgPkg.openMercato.eventTransport.contractVersion, 1)
    assert.ok(existsSync(path.join(consumerDefaultDir, 'package/dist/index.js')), 'PostgreSQL packed dist/index.js must exist')
    assert.equal(
      Boolean(extractedPgPkg.dependencies?.['@open-mercato/event-transport-provider-nats']),
      false,
      'PostgreSQL default package must not depend on NATS',
    )

    // Verify @open-mercato/events package.json depends on postgres provider and NOT on NATS
    const eventsPkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages/events/package.json'), 'utf8'))
    assert.ok(eventsPkg.dependencies['@open-mercato/event-transport-provider-postgres'], '@open-mercato/events must depend on default postgres provider')
    assert.equal(eventsPkg.dependencies['@open-mercato/event-transport-provider-nats'], undefined, '@open-mercato/events must keep NATS optional')

    const templatePkg = readFileSync(path.join(repoRoot, 'packages/create-app/template/package.json.template'), 'utf8')
    assert.ok(templatePkg.includes('@open-mercato/event-transport-provider-postgres'), 'create-app template must include default postgres provider')
    assert.equal(templatePkg.includes('@open-mercato/event-transport-provider-nats'), false, 'create-app template must keep NATS optional')

    // Verify packed NATS tarball contents
    const consumerNatsDir = path.join(workDir, 'consumer-nats')
    mkdirSync(consumerNatsDir, { recursive: true })
    execFileSync('tar', ['-xzf', natsTgz, '-C', consumerNatsDir])
    const extractedNatsPkg = JSON.parse(readFileSync(path.join(consumerNatsDir, 'package/package.json'), 'utf8'))
    assert.equal(extractedNatsPkg.name, '@open-mercato/event-transport-provider-nats')
    assert.equal(extractedNatsPkg.openMercato.eventTransport.id, 'open-mercato/nats')
    assert.equal(extractedNatsPkg.openMercato.eventTransport.contractVersion, 1)
    assert.ok(existsSync(path.join(consumerNatsDir, 'package/dist/index.js')), 'NATS packed dist/index.js must exist')

    // -------------------------------------------------------------------------
    // Case B: Out-of-repo partner driver + real multi-process web read / worker publish
    //         against real PostgreSQL and real Core NATS!
    // -------------------------------------------------------------------------
    const partnerDir = path.join(workDir, 'partner-driver')
    mkdirSync(partnerDir, { recursive: true })
    writeFileSync(
      path.join(partnerDir, 'package.json'),
      JSON.stringify({
        name: '@partner/custom-event-transport',
        version: '1.2.3',
        type: 'module',
        main: './index.mjs',
        openMercato: {
          eventTransport: {
            contractVersion: 1,
            id: 'partner/custom',
            edition: 'oss',
          },
        },
      }, null, 2),
    )
    writeFileSync(
      path.join(partnerDir, 'index.mjs'),
      `
import { createNatsEventTransport } from ${JSON.stringify(path.join(repoRoot, 'packages/event-transport-provider-nats/dist/index.js'))}
export const eventTransport = {
  id: 'partner/custom',
  packageName: '@partner/custom-event-transport',
  contractVersion: 1,
  packageVersion: '1.2.3',
  edition: 'oss',
  createTransport({ settings, env }) {
    const inner = createNatsEventTransport(settings, env)
    return {
      ...inner,
      id: 'partner/custom',
    }
  },
}
`,
    )

    // Run a separate child web-reader process and child worker-publisher process
    // exercising BOTH default PostgreSQL and partner/Core NATS across real OS processes!
    const harnessScript = path.join(workDir, 'child-harness.mjs')
    writeFileSync(
      harnessScript,
      `
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createModuleEvents } from ${JSON.stringify(path.join(repoRoot, 'packages/shared/dist/modules/events/index.js'))}
import {
  publishCrossProcessEvent,
  registerCrossProcessEventListener,
  waitForBrowserEventTransportReady,
} from ${JSON.stringify(path.join(repoRoot, 'packages/events/dist/bridge.js'))}
import {
  closeEventTransports,
  defineEventTransportRegistration,
  initializeEventTransports,
} from ${JSON.stringify(path.join(repoRoot, 'packages/events/dist/transport.js'))}
import { eventTransport as pgTransport } from ${JSON.stringify(path.join(repoRoot, 'packages/event-transport-provider-postgres/dist/index.js'))}

createModuleEvents({
  moduleId: 'packed_smoke',
  events: [
    { id: 'packed_smoke.ping', label: 'Ping', clientBroadcast: true },
  ],
})

const mode = process.env.HARNESS_MODE
const role = process.env.HARNESS_ROLE
const pgMeta = JSON.parse(readFileSync(${JSON.stringify(path.join(repoRoot, 'packages/event-transport-provider-postgres/package.json'))}, 'utf8'))
const partnerMeta = JSON.parse(readFileSync(${JSON.stringify(path.join(partnerDir, 'package.json'))}, 'utf8'))

const registrations = [
  defineEventTransportRegistration({
    packageMetadata: pgMeta,
    load: async () => pgTransport,
    settings: () => ({}),
  }),
  defineEventTransportRegistration({
    packageMetadata: partnerMeta,
    load: async () => (await import(${JSON.stringify(path.join(partnerDir, 'index.mjs'))})).eventTransport,
    settings: () => ({
      servers: [process.env.NATS_URL],
      namespace: process.env.OM_EVENT_TRANSPORT_NAMESPACE,
    }),
  }),
]

await initializeEventTransports(registrations)

if (role === 'web') {
  const received = []
  const unsub = registerCrossProcessEventListener((envelope) => {
    received.push(envelope)
  }, { lane: 'browser' })
  assert.equal(await waitForBrowserEventTransportReady({ timeoutMs: 5_000 }), true)
  process.stdout.write('READY\\n')
  const deadline = Date.now() + 10_000
  while (received.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50))
  }
  unsub()
  await closeEventTransports()
  assert.equal(received.length, 1, 'Expected 1 cross-process event in web reader')
  assert.equal(received[0].payload.mode, mode)
  process.stdout.write('RECEIVED:' + received[0].payload.id + '\\n')
} else if (role === 'worker') {
  await publishCrossProcessEvent('packed_smoke.ping', { id: 'msg-' + mode, mode, tenantId: 't1' }, { tenantId: 't1' })
  await closeEventTransports()
  process.stdout.write('PUBLISHED:' + mode + '\\n')
}
`,
    )

    const { spawn } = await import('node:child_process')
    async function runCrossProcessCheck(mode, extraEnv) {
      const env = {
        ...process.env,
        DATABASE_URL: databaseUrl,
        NATS_URL: natsServerUrl,
        HARNESS_MODE: mode,
        ...extraEnv,
      }
      const webProc = spawn(process.execPath, [harnessScript], {
        env: { ...env, HARNESS_ROLE: 'web' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let webStdout = ''
      let webStderr = ''
      webProc.stdout.on('data', (chunk) => { webStdout += chunk.toString() })
      webProc.stderr.on('data', (chunk) => { webStderr += chunk.toString() })

      const readyDeadline = Date.now() + 10_000
      while (!webStdout.includes('READY') && Date.now() < readyDeadline) {
        if (webProc.exitCode !== null) {
          throw new Error(`Web process exited early (${webProc.exitCode}): ${webStderr}`)
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(webStdout.includes('READY'), `Web reader failed to become ready for ${mode}: ${webStderr}`)

      // Wait briefly for PG LISTEN registration in default mode
      if (mode === 'postgres-default') {
        await new Promise((r) => setTimeout(r, 250))
      }

      const workerOut = execFileSync(process.execPath, [harnessScript], {
        env: { ...env, HARNESS_ROLE: 'worker' },
        encoding: 'utf8',
      })
      assert.ok(workerOut.includes(`PUBLISHED:${mode}`), `Worker publish failed for ${mode}`)

      const exitCode = await new Promise((resolve) => webProc.on('close', resolve))
      assert.equal(exitCode, 0, `Web reader exited with ${exitCode}: ${webStderr}`)
      assert.ok(webStdout.includes(`RECEIVED:msg-${mode}`), `Web reader did not receive expected message for ${mode}`)
    }

    await runCrossProcessCheck('postgres-default', { OM_BROWSER_EVENT_TRANSPORT: '' })
    await runCrossProcessCheck('partner-nats', {
      OM_BROWSER_EVENT_TRANSPORT: 'partner/custom',
      OM_EVENT_TRANSPORT_NAMESPACE: 'packed-ns',
    })

    console.log(
      JSON.stringify({
        packedQualification: 'passed',
        defaultPostgresTarballVerified: true,
        natsOptionalInDefaultTemplate: true,
        natsTarballVerified: true,
        crossProcessPostgresDefault: 'passed',
        crossProcessPartnerDriverOverNats: 'passed',
      }, null, 2),
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    await Promise.allSettled([pgContainer.stop(), natsContainer.stop()])
  }
}

await main()
